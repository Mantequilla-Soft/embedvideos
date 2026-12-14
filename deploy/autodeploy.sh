#!/usr/bin/env bash
# Auto-deploy the upload service from GitHub.
#
# Installed as a fixed copy (/usr/local/sbin/embedvideos-autodeploy) and run as
# root by embedvideos-autodeploy.timer every 2 minutes; see deploy/README.md.
# Settings come from /etc/default/embedvideos-autodeploy (the unit's
# EnvironmentFile).
#
# Each tick checks once and exits. When the branch on GitHub has moved and the
# `ci-ok` check of that exact commit passed, it:
#   1. waits until no upload is in flight (see "Upload gate" below),
#   2. copies dist/ aside, fast-forwards the checkout, runs `npm ci` when the
#      lockfile changed and `npm run build`, all as the checkout's owner,
#   3. checks the upload gate again and restarts the service,
#   4. health-checks it: /health answers twice in a row and tusd runs.
# A failed build puts the old commit and dist/ back without a restart. A failed
# health check puts them back and restarts the old version. A failed commit is
# not tried again; the next merge is.
#
# Root only takes the lock, keeps the state files, restarts and checks the
# service. git, npm and the build run as the checkout's owner with a clean
# environment, so nothing from the repository runs as root.
#
# Upload gate: a restart kills tusd and every upload in flight. The service is
# busy while ANY of these holds:
#   - a tusd `*.lock` file is in the upload dir, at any age (tusd writes it when
#     an upload starts, so an age filter would miss long uploads);
#   - the service or its tusd child holds a file in the upload dir open for
#     writing (lsof; tusd uploads and simple uploads);
#   - a `chunked-*` or `simple-*` file there changed in the last
#     CHUNK_ACTIVE_MIN minutes (the chunked path opens and closes its file per
#     chunk, so only the mtime shows it);
#   - /health reports activeUploads > 0.
# Busy: the deploy waits, one check per tick, up to UPLOAD_WAIT_MAX_MIN minutes;
# then the deploy of that commit is CANCELLED (the next merge starts a fresh
# wait; `touch $STATE_DIR/force` deploys it now, uploads or not).
#
# `embedvideos-autodeploy --check` only reports: the running and the GitHub
# commit, the CI check, the upload gate, /health and the state files. It changes
# nothing.
#
# Logs: journalctl -u embedvideos-autodeploy

set -euo pipefail

MODE=deploy
case "${1:-}" in
  '') ;;
  --check) MODE=check ;;
  *) echo "usage: $0 [--check]" >&2; exit 2 ;;
esac

# Settings: the unit's EnvironmentFile. Run by hand (sudo embedvideos-autodeploy
# --check), the same file is read here, if it is root's and nobody else can write it.
CONF_FILE=${AUTODEPLOY_CONF:-/etc/default/embedvideos-autodeploy}
if [ -z "${REPO_DIR:-}" ] && [ -f "$CONF_FILE" ]; then
  read -r conf_owner conf_mode < <(stat -c '%U %a' "$CONF_FILE")
  if { [ "$conf_owner" = root ] || [ "$conf_owner" = "$(id -un)" ]; } && [ $(( 8#$conf_mode & 8#022 )) -eq 0 ]; then
    set -a
    # shellcheck source=/dev/null
    . "$CONF_FILE"
    set +a
  else
    echo "[autodeploy] ignoring $CONF_FILE: it must belong to root and not be writable by group or others" >&2
  fi
fi

: "${REPO_DIR:?set REPO_DIR (the service checkout) in /etc/default/embedvideos-autodeploy}"
: "${SERVICE:?set SERVICE (the systemd unit of the upload service) in /etc/default/embedvideos-autodeploy}"
REPO_SLUG=${REPO_SLUG:-Mantequilla-Soft/embedvideos}
REPO_URL=${REPO_URL:-https://github.com/$REPO_SLUG.git}
GITHUB_API=${GITHUB_API:-https://api.github.com}
BRANCH=${BRANCH:-master}
CHECK_NAME=${CHECK_NAME:-ci-ok}
HEALTH_URL=${HEALTH_URL:-http://127.0.0.1:3000/health}
UPLOAD_DIR=${UPLOAD_DIR:-$REPO_DIR/uploads}
TUSD_NAME=${TUSD_NAME:-tusd}
# Directory with the node and npm to build with. Empty: the node the service runs
# (its ExecStart), else the first node on PATH.
NODE_DIR=${NODE_DIR:-}
STATE_DIR=${STATE_DIR:-/var/lib/embedvideos-autodeploy}
LOCK_FILE=${LOCK_FILE:-/run/lock/embedvideos-deploy.lock}
UPLOAD_WAIT_MAX_MIN=${UPLOAD_WAIT_MAX_MIN:-360}
RESTART_WAIT_MAX_MIN=${RESTART_WAIT_MAX_MIN:-15}
CHUNK_ACTIVE_MIN=${CHUNK_ACTIVE_MIN:-5}
KEEP_BACKUPS=${KEEP_BACKUPS:-3}
HEALTH_TIMEOUT_SEC=${HEALTH_TIMEOUT_SEC:-60}
STABLE_SEC=${STABLE_SEC:-10}
POLL_SEC=${POLL_SEC:-20}
HEALTH_POLL_SEC=${HEALTH_POLL_SEC:-2}
# A file (root only, mode 600) whose first line is a Discord webhook URL. Empty: no messages.
NOTIFY_WEBHOOK_FILE=${NOTIFY_WEBHOOK_FILE:-}
NOTIFY_NAME=${NOTIFY_NAME:-$(hostname -s 2>/dev/null || echo box)}
SKIP_RESTART=${SKIP_RESTART:-0}   # testing only

log() { echo "[autodeploy] $*"; }

# Log a message only the first time it is seen for a key (no line every tick).
# Returns 0 when it logged.
log_once() {
  local key=$1; shift
  if [ "$(cat "$STATE_DIR/$key" 2>/dev/null)" != "$*" ]; then
    echo "$*" > "$STATE_DIR/$key"
    log "$*"
    return 0
  fi
  return 1
}

# A short message to Discord. The webhook URL never reaches the log or argv.
notify() {
  if [ -z "$NOTIFY_WEBHOOK_FILE" ] || [ ! -r "$NOTIFY_WEBHOOK_FILE" ]; then return 0; fi
  local hook
  hook=$(head -n 1 "$NOTIFY_WEBHOOK_FILE" | tr -d '[:space:]')
  [ -n "$hook" ] || return 0
  jq -cn --arg c "embedvideos ($NOTIFY_NAME): $*" '{content: $c}' \
    | curl -fsS -o /dev/null --max-time 10 -K <(printf 'url = "%s"\n' "$hook") \
        -H 'Content-Type: application/json' --data-binary @- \
    || log "could not send the Discord message"
}

for tool in git curl jq flock lsof find; do
  command -v "$tool" >/dev/null || { log "missing tool: $tool"; exit 1; }
done

APP_USER=$(stat -c %U "$REPO_DIR")
APP_HOME=$(getent passwd "$APP_USER" | cut -d: -f6)
if [ -z "$NODE_DIR" ]; then
  exec_path=$(systemctl show -p ExecStart --value "$SERVICE" 2>/dev/null | grep -oE 'path=[^ ;]+' | head -n 1 | cut -d= -f2 || true)
  if [ "$(basename "${exec_path:-x}")" = node ]; then
    NODE_DIR=$(dirname "$exec_path")
  elif command -v node >/dev/null; then
    NODE_DIR=$(dirname "$(command -v node)")
  fi
fi
APP_PATH="${NODE_DIR:+$NODE_DIR:}/usr/local/bin:/usr/bin:/bin"

# Run a command as the checkout's owner with a clean environment.
as_app() {
  if [ "$(id -un)" = "$APP_USER" ]; then
    env -i HOME="$APP_HOME" PATH="$APP_PATH" LANG=C.UTF-8 "$@"
  else
    runuser -u "$APP_USER" -- env -i HOME="$APP_HOME" PATH="$APP_PATH" LANG=C.UTF-8 "$@"
  fi
}
git_app() { as_app git -C "$REPO_DIR" "$@"; }
in_repo() { as_app bash -euo pipefail -c "cd \"\$1\" && $1" _ "$REPO_DIR"; }

# 0 = busy (BUSY_WHY says why), 1 = no upload in flight. See the header.
uploads_busy() {
  local why=() n main pids kids real
  real=$(realpath -m "$UPLOAD_DIR")
  n=$(find "$UPLOAD_DIR" -maxdepth 1 -name '*.lock' 2>/dev/null | wc -l || true)
  [ "$n" -gt 0 ] && why+=("$n tusd lock file(s)")
  main=$(systemctl show -p MainPID --value "$SERVICE" 2>/dev/null || echo 0)
  if [ -n "$main" ] && [ "$main" != 0 ]; then
    pids=$main
    kids=$(pgrep -P "$main" 2>/dev/null | paste -sd, - || true)
    [ -n "$kids" ] && pids="$pids,$kids"
    n=$(lsof -nP -p "$pids" 2>/dev/null \
      | awk -v d="$real/" '$4 ~ /^[0-9]+[wu]$/ && index($NF, d) == 1 { c++ } END { print c + 0 }' || true)
    [ "$n" -gt 0 ] && why+=("$n upload file(s) open for writing")
  fi
  n=$(find "$UPLOAD_DIR" -maxdepth 1 \( -name 'chunked-*' -o -name 'simple-*' \) \
        -mmin "-$CHUNK_ACTIVE_MIN" 2>/dev/null | wc -l || true)
  [ "$n" -gt 0 ] && why+=("$n chunked/simple upload(s) written in the last $CHUNK_ACTIVE_MIN min")
  n=$(curl -fsS --max-time 5 "$HEALTH_URL" 2>/dev/null | jq -r '.activeUploads // 0' 2>/dev/null || echo 0)
  [[ $n =~ ^[0-9]+$ ]] && [ "$n" -gt 0 ] && why+=("$n upload request(s) in flight (/health)")
  if [ ${#why[@]} -gt 0 ]; then
    BUSY_WHY=$(printf '%s; ' "${why[@]}"); BUSY_WHY=${BUSY_WHY%; }
    return 0
  fi
  BUSY_WHY=
  return 1
}

# Before anything changes. 0 = go on, 1 = not now (this tick ends).
FORCED=0
upload_gate() {
  if [ -f "$STATE_DIR/force" ]; then
    rm -f "$STATE_DIR/force" "$STATE_DIR/quiet_since" "$STATE_DIR/quiet" "$STATE_DIR/cancelled"
    FORCED=1
    log "force file found, deploying $short without waiting for uploads"
    return 0
  fi
  if ! uploads_busy; then
    [ -f "$STATE_DIR/quiet_since" ] && log "no upload in flight any more, deploying"
    rm -f "$STATE_DIR/quiet_since" "$STATE_DIR/quiet"
    return 0
  fi
  local now since waited
  now=$(date +%s)
  [ -f "$STATE_DIR/quiet_since" ] || echo "$now" > "$STATE_DIR/quiet_since"
  since=$(cat "$STATE_DIR/quiet_since")
  waited=$(( (now - since) / 60 ))
  if [ "$waited" -ge "$UPLOAD_WAIT_MAX_MIN" ]; then
    echo "$target" > "$STATE_DIR/cancelled"
    rm -f "$STATE_DIR/quiet_since" "$STATE_DIR/quiet"
    log "deploy of $short CANCELLED: uploads still running after ${waited} min (max $UPLOAD_WAIT_MAX_MIN): $BUSY_WHY. The next merge tries again; to deploy it now: touch $STATE_DIR/force"
    notify "deploy of $short cancelled, uploads still running after ${waited} min"
    return 1
  fi
  log_once quiet "not deploying $short while uploads are running (waiting up to $UPLOAD_WAIT_MAX_MIN min since $(date -u -d "@$since" +%H:%MZ), then cancelling)" \
    && log "  busy: $BUSY_WHY"
  return 1
}

# Right before a restart: an upload may have started during the build. Waits in
# this tick, up to RESTART_WAIT_MAX_MIN. 0 = clear (or forced), 1 = still busy.
restart_gate() {
  [ "$FORCED" = 1 ] && return 0
  local deadline said=0
  deadline=$(( $(date +%s) + RESTART_WAIT_MAX_MIN * 60 ))
  while uploads_busy; do
    [ "$said" = 0 ] && { log "upload in flight ($BUSY_WHY), waiting up to $RESTART_WAIT_MAX_MIN min before restarting"; said=1; }
    [ "$(date +%s)" -ge "$deadline" ] && return 1
    sleep "$POLL_SEC"
  done
  return 0
}

# npm ci when the lockfile differs between $1 and $2 (or node_modules is
# missing), then the TypeScript build.
build() {
  if [ ! -d "$REPO_DIR/node_modules" ] || ! git_app diff --quiet "$1" "$2" -- package-lock.json; then
    log "dependencies changed: npm ci"
    in_repo 'npm ci --no-audit --no-fund --loglevel=error'
  fi
  in_repo 'npm run build --silent'
}

# Back to $current: the commit, node_modules when the lockfile differed, and
# dist/ from the copy made before the build (or a rebuild if there was none).
put_back() {
  git_app reset -q --hard "$current"
  if ! git_app diff --quiet "$current" "$target" -- package-lock.json; then
    in_repo 'npm ci --no-audit --no-fund --loglevel=error'
  fi
  if [ -n "$backup" ] && [ -d "$REPO_DIR/$backup" ]; then
    as_app bash -euo pipefail -c 'cd "$1" && rm -rf dist && cp -a "$2" dist' _ "$REPO_DIR" "$backup"
  else
    in_repo 'npm run build --silent'
  fi
}

healthy() {
  curl -fsS -o /dev/null --max-time 5 "$HEALTH_URL" || return 1
  systemctl is-active --quiet "$SERVICE" || return 1
  local main
  main=$(systemctl show -p MainPID --value "$SERVICE" 2>/dev/null || echo 0)
  pgrep -P "$main" -x "$TUSD_NAME" >/dev/null || return 1
}

restart_and_check() {
  [ "$SKIP_RESTART" = 1 ] && { log "SKIP_RESTART=1, not restarting $SERVICE"; return 0; }
  systemctl restart "$SERVICE"
  local deadline
  deadline=$(( $(date +%s) + HEALTH_TIMEOUT_SEC ))
  while :; do
    sleep "$HEALTH_POLL_SEC"
    if healthy; then
      sleep "$STABLE_SEC"
      healthy && return 0
    fi
    [ "$(date +%s)" -ge "$deadline" ] && break
  done
  log "$SERVICE not healthy within ${HEALTH_TIMEOUT_SEC}s ($HEALTH_URL, unit active, $TUSD_NAME running)"
  systemctl status "$SERVICE" --no-pager -n 20 || true
  return 1
}

prune_backups() {
  local old
  old=$(find "$REPO_DIR" -maxdepth 1 -type d -name 'dist.bak-auto-*' -printf '%f\n' | sort | head -n "-$KEEP_BACKUPS")
  [ -z "$old" ] && return 0
  # shellcheck disable=SC2086 # names are ours: dist.bak-auto-<time>-<sha>
  as_app bash -c 'cd "$1" && shift && rm -rf -- "$@"' _ "$REPO_DIR" $old
}

# --check: report, change nothing. Exit 1 when something would stop a deploy.
check_mode() {
  local head branch remote runs st=none co=none problems=0 f
  branch=$(git_app symbolic-ref -q --short HEAD || echo "a detached HEAD")
  head=$(git_app rev-parse HEAD)
  echo "checkout:  $REPO_DIR (owner $APP_USER), on $branch at ${head:0:7}"
  [ "$branch" = "$BRANCH" ] || { echo "           not on $BRANCH: deploys are refused"; problems=1; }
  if git_app diff --quiet HEAD; then
    echo "changes:   none to tracked files"
  else
    echo "changes:   LOCAL CHANGES to tracked files: deploys are refused"; problems=1
  fi
  echo "service:   $SERVICE ($(systemctl is-active "$SERVICE" 2>/dev/null || true))"
  if [ -n "$NODE_DIR" ]; then echo "node:      $NODE_DIR"; else echo "node:      NOT FOUND (set NODE_DIR)"; problems=1; fi
  remote=$(git_app ls-remote "$REPO_URL" "refs/heads/$BRANCH" 2>/dev/null | cut -f1 || true)
  if [ -z "$remote" ]; then
    echo "github:    $BRANCH not reachable"; problems=1
  elif [ "$remote" = "$head" ]; then
    echo "github:    $BRANCH at ${remote:0:7}, nothing to deploy"
  else
    if runs=$(curl -fsS --max-time 20 -H 'Accept: application/vnd.github+json' \
        "$GITHUB_API/repos/$REPO_SLUG/commits/$remote/check-runs?check_name=$CHECK_NAME" 2>/dev/null); then
      read -r st co < <(jq -r '.check_runs | sort_by(.started_at) | last | "\(.status // "none") \(.conclusion // "none")"' <<<"$runs" 2>/dev/null) || true
    fi
    echo "github:    $BRANCH at ${remote:0:7}: deploys once $CHECK_NAME passed and no upload runs ($CHECK_NAME now: $st / $co)"
  fi
  if curl -fsS -o /dev/null --max-time 5 "$HEALTH_URL" 2>/dev/null; then
    echo "health:    $HEALTH_URL answers"
  else
    echo "health:    $HEALTH_URL NOT answering"; problems=1
  fi
  if [ ! -d "$UPLOAD_DIR" ]; then
    echo "uploads:   $UPLOAD_DIR NOT FOUND (set UPLOAD_DIR): deploys are refused"; problems=1
  elif uploads_busy; then
    echo "uploads:   busy: $BUSY_WHY"
  else
    echo "uploads:   none in flight"
  fi
  for f in failed cancelled; do
    [ -f "$STATE_DIR/$f" ] && echo "state:     $f: $(cut -c1-7 "$STATE_DIR/$f") (not tried again until a newer commit)"
  done
  [ -f "$STATE_DIR/quiet_since" ] && echo "state:     waiting for uploads since $(date -u -d "@$(cat "$STATE_DIR/quiet_since")" +%H:%MZ)"
  [ -f "$STATE_DIR/force" ] && echo "state:     force file present: the next tick deploys without waiting for uploads"
  echo "(read-only check: nothing was changed)"
  return "$problems"
}

if [ "$MODE" = check ]; then
  # Called as a condition, so one failing probe doesn't end the report early.
  if check_mode; then exit 0; else exit 1; fi
fi

mkdir -p "$STATE_DIR"
exec 9>"$LOCK_FILE"
flock -n 9 || { log "another deploy is running, skipping"; exit 0; }

# Public repo: fetch over HTTPS, no key needed.
if ! git_app fetch -q "$REPO_URL" "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH" 2>"$STATE_DIR/fetch.err"; then
  log_once fetch "git fetch failed, retrying next tick: $(head -c 300 "$STATE_DIR/fetch.err")" || true
  exit 0
fi
rm -f "$STATE_DIR/fetch"
current=$(git_app rev-parse HEAD)
target=$(git_app rev-parse "origin/$BRANCH")
[ "$current" = "$target" ] && exit 0

short=${target:0:7}
[ "$(cat "$STATE_DIR/failed" 2>/dev/null)" = "$target" ] && exit 0
# Cancelled for uploads: wait for a newer commit, or the force file.
[ "$(cat "$STATE_DIR/cancelled" 2>/dev/null)" = "$target" ] && [ ! -f "$STATE_DIR/force" ] && exit 0

if ! git_app merge-base --is-ancestor HEAD "origin/$BRANCH"; then
  log_once blocked "HEAD ${current:0:7} is not an ancestor of origin/$BRANCH (local commits?), not deploying $short" || true
  exit 0
fi
if ! git_app diff --quiet HEAD; then
  log_once blocked "tracked files in $REPO_DIR have local changes, not deploying $short" \
    && git_app status --short --untracked-files=no
  exit 0
fi
if [ ! -d "$UPLOAD_DIR" ]; then
  log_once blocked "upload dir $UPLOAD_DIR not found, so uploads can't be checked; set UPLOAD_DIR, not deploying $short" || true
  exit 0
fi
rm -f "$STATE_DIR/blocked"

# Gate on the ci-ok check of this exact commit.
runs=$(curl -fsS --max-time 20 -H 'Accept: application/vnd.github+json' \
  "$GITHUB_API/repos/$REPO_SLUG/commits/$target/check-runs?check_name=$CHECK_NAME") || {
  log_once api "GitHub API unreachable, retrying next tick" || true; exit 0; }
rm -f "$STATE_DIR/api"
status=none conclusion=none
read -r status conclusion < <(jq -r '.check_runs | sort_by(.started_at) | last | "\(.status // "none") \(.conclusion // "none")"' <<<"$runs" 2>/dev/null) || true
if [ "$status" != completed ]; then
  log_once waiting "waiting for CI on $short (check $CHECK_NAME: $status)" || true
  exit 0
fi
if [ "$conclusion" != success ]; then
  echo "$target" > "$STATE_DIR/failed"
  log "CI did not pass on $short ($CHECK_NAME: $conclusion), not deploying it"
  exit 0
fi

upload_gate || exit 0

subject=$(git_app log -1 --format=%s "$target")
backup=
if [ -d "$REPO_DIR/dist" ]; then
  backup="dist.bak-auto-$(date -u +%Y%m%dT%H%M%SZ)-${current:0:7}"
  as_app bash -euo pipefail -c 'cd "$1" && cp -a dist "$2"' _ "$REPO_DIR" "$backup"
fi
log "deploying ${current:0:7} -> $short: $subject${backup:+ (old dist in $backup)}"
if ! git_app merge --ff-only -q "origin/$BRANCH"; then
  echo "$target" > "$STATE_DIR/failed"
  log "fast-forward to $short FAILED (untracked files in the way?), still on ${current:0:7}"
  notify "deploy of $short failed: the checkout could not be fast-forwarded"
  exit 1
fi

if ! build "$current" "$target"; then
  echo "$target" > "$STATE_DIR/failed"
  log "build of $short FAILED, putting ${current:0:7} back (the service was not restarted)"
  put_back
  notify "build of $short failed, still on ${current:0:7}"
  exit 1
fi

if ! restart_gate; then
  log "upload still in flight after $RESTART_WAIT_MAX_MIN min, putting ${current:0:7} back without a restart; the next tick tries again"
  put_back
  exit 0
fi

if restart_and_check; then
  rm -f "$STATE_DIR/waiting" "$STATE_DIR/quiet" "$STATE_DIR/quiet_since"
  prune_backups || log "could not remove old dist backups"
  log "deployed $short"
  notify "deployed $short: $subject"
  exit 0
fi

echo "$target" > "$STATE_DIR/failed"
log "deploy of $short FAILED, rolling back to ${current:0:7}"
put_back
# The new version failed its health check, so it is not taking uploads through
# Express; a lock or file left by an upload that was cut off must not keep the
# old version from coming back.
restart_gate || log "upload signals still present ($BUSY_WHY), restarting ${current:0:7} anyway: the failed version can't finish them"
if restart_and_check; then
  log "rolled back to ${current:0:7}"
  notify "deploy of $short failed its health check, rolled back to ${current:0:7}"
else
  log "ROLLBACK FAILED, $SERVICE needs a manual look"
  notify "deploy of $short failed and the rollback to ${current:0:7} failed too: $SERVICE needs a manual look"
fi
exit 1
