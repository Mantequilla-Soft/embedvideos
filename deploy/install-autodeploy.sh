#!/usr/bin/env bash
# Install (or update) the auto-deployer on a box that runs the upload service.
# Run as root, from the service's checkout:
#
#   sudo deploy/install-autodeploy.sh [--service <unit>] [--health-url <url>]
#                                     [--webhook-file <path>] [/path/to/checkout]
#
# Defaults: the checkout this script sits in; the systemd unit whose
# WorkingDirectory (or ExecStart) is that checkout; the port that unit listens
# on whose /health answers; the upload dir tusd was started with.
#
# It installs deploy/autodeploy.sh as /usr/local/sbin/embedvideos-autodeploy
# (root, 755) and the service + timer units, writes
# /etc/default/embedvideos-autodeploy only when it is missing (kept on re-runs:
# edit it by hand), enables the timer and runs one read-only check.
# Re-run it after a deploy changed deploy/autodeploy.sh: the installed copy
# only changes here, never by a deploy.
#
# It reads no .env file. --webhook-file names a root-only file holding a Discord
# webhook URL; the file is never read here.
set -euo pipefail

NAME=embedvideos-autodeploy
BRANCH=master
# Testing only: install under this directory instead of / (also skips the root check).
PREFIX=${AUTODEPLOY_INSTALL_PREFIX:-}
SBIN=$PREFIX/usr/local/sbin/$NAME
UNIT_DIR=$PREFIX/etc/systemd/system
CONF=$PREFIX/etc/default/$NAME
STATE=/var/lib/$NAME

die() { echo "install-autodeploy: $*" >&2; exit 1; }
say() { echo "== $*"; }
usage() { sed -n '5,6p' "$0" | sed 's/^# *//'; }

service=; health=; webhook=; repo=
while [ $# -gt 0 ]; do
  case "$1" in
    --service) service=${2:?--service needs a unit name}; shift 2 ;;
    --health-url) health=${2:?--health-url needs a URL}; shift 2 ;;
    --webhook-file) webhook=${2:?--webhook-file needs a path}; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    -*) usage >&2; die "unknown option $1" ;;
    *) [ -z "$repo" ] || die "one checkout only"; repo=$1; shift ;;
  esac
done

[ -n "$PREFIX" ] || [ "$(id -u)" -eq 0 ] || die "run it as root: sudo $0"
for tool in git curl jq flock lsof systemctl find stat; do
  command -v "$tool" >/dev/null || die "missing $tool (Debian/Ubuntu: apt install git curl jq util-linux lsof)"
done

SRC="$(cd "$(dirname "$0")" && pwd)"
for f in autodeploy.sh "$NAME.service" "$NAME.timer"; do
  [ -f "$SRC/$f" ] || die "$SRC/$f is missing"
done
repo=$(cd "${repo:-$SRC/..}" && pwd)

say "checkout $repo"
[ -e "$repo/.git" ] || die "$repo is not a git checkout"
owner=$(stat -c %U "$repo")
[ "$owner" != root ] || die "$repo belongs to root. Deploys build as the checkout's owner, so chown -R it to the user the service runs as first."
owner_home=$(getent passwd "$owner" | cut -d: -f6)
og() {
  if [ "$(id -un)" = "$owner" ]; then
    env -i HOME="$owner_home" PATH=/usr/local/bin:/usr/bin:/bin git -C "$repo" "$@"
  else
    runuser -u "$owner" -- env -i HOME="$owner_home" PATH=/usr/local/bin:/usr/bin:/bin git -C "$repo" "$@"
  fi
}
branch=$(og symbolic-ref -q --short HEAD || true)
[ "$branch" = "$BRANCH" ] || die "$repo is on ${branch:-a detached HEAD}, not $BRANCH. Check out $BRANCH first."
og diff --quiet HEAD || die "$repo has local changes to tracked files (git status). Commit or drop them first: deploys refuse a changed checkout."
echo "owner $owner, on $BRANCH at $(og rev-parse --short HEAD)"

say "service"
if [ -z "$service" ]; then
  mapfile -t found < <(
    systemctl list-units --type=service --all --no-legend --plain 2>/dev/null \
      | sed 's/^[^[:alnum:]]*//' | awk '$1 ~ /\.service$/ { print $1 }' \
      | xargs -r systemctl show -p Id -p WorkingDirectory -p ExecStart 2>/dev/null \
      | awk -v d="$repo" 'BEGIN { RS = ""; FS = "\n" }
          { id = ""; hit = 0
            for (i = 1; i <= NF; i++) {
              if ($i ~ /^Id=/) id = substr($i, 4)
              if ($i ~ /^WorkingDirectory=/) { w = substr($i, 18); sub(/^[-!~]+/, "", w); if (w == d) hit = 1 }
              if ($i ~ /^ExecStart=/ && index($i, d "/dist/")) hit = 1
            }
            if (hit && id != "" && id !~ /^embedvideos-autodeploy/) print id }' \
      | sort -u)
  case ${#found[@]} in
    1) service=${found[0]} ;;
    0) die "no systemd unit runs $repo. Pass --service <unit>." ;;
    *) die "several units run $repo (${found[*]}). Pass --service <unit>." ;;
  esac
fi
systemctl cat "$service" >/dev/null 2>&1 || die "no systemd unit $service"
echo "$service ($(systemctl is-active "$service" 2>/dev/null || true))"
suser=$(systemctl show -p User --value "$service" 2>/dev/null || true)
if [ -n "$suser" ] && [ "$suser" != "$owner" ]; then
  echo "note: $service runs as $suser but $repo belongs to $owner; builds run as $owner"
fi
main=$(systemctl show -p MainPID --value "$service" 2>/dev/null || echo 0)

if [ -z "$health" ] && [ -n "$main" ] && [ "$main" != 0 ] && command -v ss >/dev/null; then
  for port in $(ss -ltnpH 2>/dev/null | awk -v p="pid=$main," 'index($0, p) { n = split($4, a, ":"); print a[n] }' | sort -un); do
    if curl -fsS --max-time 5 "http://127.0.0.1:$port/health" 2>/dev/null | jq -e 'has("activeUploads")' >/dev/null 2>&1; then
      health="http://127.0.0.1:$port/health"; break
    fi
  done
fi
if [ -z "$health" ]; then
  health=http://127.0.0.1:3000/health
  echo "note: could not find the service's /health, using $health (pass --health-url, or edit $CONF)"
fi
echo "health $health"

updir=
if [ -n "$main" ] && [ "$main" != 0 ]; then
  tpid=$(pgrep -P "$main" -x tusd 2>/dev/null | head -n 1 || true)
  if [ -n "$tpid" ]; then
    updir=$(ps -o args= -p "$tpid" 2>/dev/null | sed -n 's/.*--upload-dir \([^ ]*\).*/\1/p')
  fi
fi
if [ -n "$updir" ]; then
  echo "uploads $updir (from tusd)"
  [ "$updir" = "$repo/uploads" ] && updir=
elif [ -d "$repo/uploads" ]; then
  echo "uploads $repo/uploads"
else
  echo "note: tusd is not running and $repo/uploads does not exist: set UPLOAD_DIR in $CONF, or deploys are refused"
fi

if [ -n "$webhook" ]; then
  case "$webhook" in /*) ;; *) die "--webhook-file needs an absolute path" ;; esac
  if [ -e "$webhook" ]; then
    read -r wo wm < <(stat -c '%U %a' "$webhook")
    { [ "$wo" = root ] && [ "$wm" = 600 ]; } || echo "note: $webhook should belong to root with mode 600 (now $wo $wm)"
  else
    echo "note: $webhook does not exist yet; put the webhook URL on its first line, root-owned, mode 600"
  fi
fi

say "settings $CONF"
if [ -e "$CONF" ]; then
  echo "kept the existing file (edit it by hand to change a setting)"
else
  mkdir -p "$(dirname "$CONF")"
  tmp=$(mktemp "$CONF.XXXXXX")
  {
    echo "# Settings for $NAME, written by deploy/install-autodeploy.sh on $(date -u +%Y-%m-%d)."
    echo "# Kept when the installer runs again: edit by hand. Plain KEY=value lines, no"
    echo "# comments after a value. All settings: deploy/autodeploy.env.example."
    echo "REPO_DIR=$repo"
    echo "SERVICE=$service"
    echo "HEALTH_URL=$health"
    [ -n "$updir" ] && echo "UPLOAD_DIR=$updir"
    echo "UPLOAD_WAIT_MAX_MIN=360"
    echo "RESTART_WAIT_MAX_MIN=15"
    if [ -n "$webhook" ]; then
      echo "NOTIFY_WEBHOOK_FILE=$webhook"
    else
      echo "# Discord messages: a root-only file (mode 600) whose first line is the webhook URL."
      echo "#NOTIFY_WEBHOOK_FILE=/etc/$NAME.webhook"
    fi
  } > "$tmp"
  chmod 644 "$tmp"
  mv "$tmp" "$CONF"
  echo "written"
fi
grep -v '^#' "$CONF" | sed 's/^/  /'

say "files"
mkdir -p "$(dirname "$SBIN")" "$UNIT_DIR"
own=(); [ -n "$PREFIX" ] || own=(-o root -g root)
install -m 755 "${own[@]}" "$SRC/autodeploy.sh" "$SBIN"
install -m 644 "${own[@]}" "$SRC/$NAME.service" "$UNIT_DIR/$NAME.service"
install -m 644 "${own[@]}" "$SRC/$NAME.timer" "$UNIT_DIR/$NAME.timer"
echo "$SBIN, $UNIT_DIR/$NAME.service, $UNIT_DIR/$NAME.timer"
systemctl daemon-reload
systemctl enable --now "$NAME.timer"
echo "timer enabled"

say "check (read-only)"
( set -a
  # shellcheck source=/dev/null
  . "$CONF"
  set +a
  "$SBIN" --check ) || echo "(the check found something to look at, see above)"

cat <<EOF

Installed. Every 2 minutes the timer deploys the newest commit on $BRANCH once its
ci-ok check passed and no upload is in flight.
  watch:     journalctl -u $NAME -f
  check:     sudo $NAME --check
  run now:   sudo systemctl start $NAME
  pause:     sudo systemctl stop $NAME.timer      (resume: sudo systemctl start $NAME.timer)
  turn off:  sudo systemctl disable --now $NAME.timer
  deploy a commit cancelled for uploads now:  sudo touch $STATE/force
  retry a failed commit after re-running CI:  sudo rm $STATE/failed
  update the deployer itself: run this installer again.
EOF
