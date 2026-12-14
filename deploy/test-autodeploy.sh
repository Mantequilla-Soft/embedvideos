#!/usr/bin/env bash
# Tests for deploy/autodeploy.sh, in a sandbox: a local git origin, a checkout
# owned by the current user, and stubs for curl (GitHub checks, /health, the
# Discord webhook), npm, systemctl, pgrep and lsof. Nothing touches the box it
# runs on.
#
#   bash deploy/test-autodeploy.sh          all cases
#   bash deploy/test-autodeploy.sh busy     only cases whose name contains "busy"
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/autodeploy.sh"
ONLY="${1:-}"
ROOT=$(mktemp -d); trap 'rm -rf "$ROOT"' EXIT
PASS=0; FAIL=0; CASE=
GIT_ID=(-c user.name=test -c user.email=test@example.invalid)

ok()  { PASS=$((PASS+1)); echo "  ok    $CASE: $1"; }
bad() { FAIL=$((FAIL+1)); echo "  FAIL  $CASE: $1"; }
assert_eq() { if [ "$1" = "$2" ]; then ok "$3"; else bad "$3 (got '$1', want '$2')"; fi; }
assert_contains() { if grep -qF -- "$2" <<<"$1"; then ok "$3"; else bad "$3 (missing '$2')"; fi; }
assert_not_contains() { if grep -qF -- "$2" <<<"$1"; then bad "$3 (found '$2')"; else ok "$3"; fi; }
want() { [ -z "$ONLY" ] || [[ "$1" == *"$ONLY"* ]]; }
t() { CASE=$1; want "$1"; }

stub() {   # name, body on stdin: a stub in $SB/bin with $SB baked in
  { echo '#!/usr/bin/env bash'; echo "SB=$SB"; cat; } > "$SB/bin/$1"; chmod +x "$SB/bin/$1"
}

setup() {
  SB=$(mktemp -d "$ROOT/sb.XXXX")
  mkdir -p "$SB"/{bin,state,ctl}
  : > "$SB/calls.log"
  EXTRA=()

  # curl: GitHub check-runs, /health, and the webhook (its URL comes in a -K file).
  stub curl <<'EOF'
url=; kfile=
while [ $# -gt 0 ]; do
  case "$1" in
    -K) kfile=$2; shift ;;
    -H|-o|--max-time|--data-binary) shift ;;
    http*) url=$1 ;;
  esac
  shift
done
if [ -n "$kfile" ]; then
  hook=$(sed -n 's/^url = "\(.*\)"$/\1/p' "$kfile")
  if [ "$hook" = "$(cat "$SB/hook.url" 2>/dev/null)" ]; then m=match; else m=wrong; fi
  echo "notify hook=$m $(cat)" >> "$SB/calls.log"
  exit 0
fi
case "$url" in
  */check-runs*)
    echo checkruns >> "$SB/calls.log"
    [ -f "$SB/ctl/api_down" ] && exit 7
    st=$(cat "$SB/ctl/ci" 2>/dev/null || echo success)
    if [ "$st" = pending ]; then echo '{"check_runs":[{"status":"in_progress","conclusion":null,"started_at":"1"}]}'
    else echo "{\"check_runs\":[{\"status\":\"completed\",\"conclusion\":\"$st\",\"started_at\":\"1\"}]}"; fi ;;
  */health)
    if [ -f "$SB/ctl/bad" ] && grep -qF "$(cat "$SB/ctl/bad")" "$SB/repo/dist/index.js" 2>/dev/null; then exit 22; fi
    echo "{\"status\":\"ok\",\"activeUploads\":$(cat "$SB/ctl/active" 2>/dev/null || echo 0)}" ;;
  *) exit 6 ;;
esac
EOF
  stub systemctl <<'EOF'
case "$1" in
  show)
    case "$3" in
      MainPID) echo 4242 ;;
      ExecStart) echo "{ path=$SB/bin/node ; argv[]=$SB/bin/node dist/index.js ; }" ;;
    esac ;;
  is-active) exit 0 ;;
  status) echo "status of $2" ;;
  *) echo "systemctl $*" >> "$SB/calls.log" ;;
esac
EOF
  # pgrep -P <pid>: the service's children; pgrep -P <pid> -x tusd: is tusd running.
  stub pgrep <<'EOF'
if [ "${3:-}" = -x ]; then
  if [ -f "$SB/ctl/notusd" ] && grep -qF "$(cat "$SB/ctl/notusd")" "$SB/repo/dist/index.js" 2>/dev/null; then exit 1; fi
  exit 0
fi
echo 4243
EOF
  stub lsof <<'EOF'
echo "COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME"
echo "node 4242 u 20r REG 8,1 10 1 /etc/hosts"
echo "node 4242 u 21w REG 8,1 10 2 /var/log/other.log"
[ -f "$SB/ctl/writing" ] && echo "tusd 4243 u 12w REG 8,1 100 3 $(cat "$SB/ctl/writing")"
exit 0
EOF
  stub node <<<'exit 0'
  # npm runs in the checkout: `run build` writes dist/index.js from src/index.ts
  # (then fails when ctl/build_fail names the version, leaving a half build).
  stub npm <<'EOF'
echo "npm $*" >> "$SB/calls.log"
if [ "$1 $2" = "run build" ]; then
  mkdir -p dist && cp src/index.ts dist/index.js
  [ -f "$SB/ctl/lock_during_build" ] && touch "$SB/repo/uploads/during.lock"
  if [ -f "$SB/ctl/build_fail" ] && grep -qF "$(cat "$SB/ctl/build_fail")" src/index.ts; then exit 1; fi
fi
exit 0
EOF

  git init -q --bare -b master "$SB/origin.git"
  git clone -q "$SB/origin.git" "$SB/dev" 2>/dev/null
  git -C "$SB/dev" checkout -q -b master
  mkdir -p "$SB/dev/src"
  echo v1 > "$SB/dev/src/index.ts"
  echo '{"lock":1}' > "$SB/dev/package-lock.json"
  printf 'node_modules/\ndist/\ndist.bak*/\nuploads/\n' > "$SB/dev/.gitignore"
  git -C "$SB/dev" add -A; git -C "$SB/dev" "${GIT_ID[@]}" commit -qm v1
  git -C "$SB/dev" push -q origin master
  git clone -q -b master "$SB/origin.git" "$SB/repo"
  mkdir -p "$SB/repo/node_modules" "$SB/repo/uploads" "$SB/repo/dist"
  cp "$SB/repo/src/index.ts" "$SB/repo/dist/index.js"
  LIVE0=$(git -C "$SB/repo" rev-parse HEAD)
}

commit() {   # content [lock]: a new commit on origin/master, prints its sha
  echo "$1" > "$SB/dev/src/index.ts"
  [ -n "${2:-}" ] && echo "{\"lock\":\"$1\"}" > "$SB/dev/package-lock.json"
  git -C "$SB/dev" add -A; git -C "$SB/dev" "${GIT_ID[@]}" commit -qm "$1"
  git -C "$SB/dev" push -q origin master 2>/dev/null
  git -C "$SB/dev" rev-parse HEAD
}

run() {
  env PATH="$SB/bin:$PATH" REPO_DIR="$SB/repo" SERVICE=svc REPO_URL="$SB/origin.git" \
    GITHUB_API=http://api.invalid HEALTH_URL=http://127.0.0.1:9/health \
    STATE_DIR="$SB/state" LOCK_FILE="$SB/lock" NOTIFY_NAME=test \
    POLL_SEC=0 HEALTH_POLL_SEC=0 STABLE_SEC=0 HEALTH_TIMEOUT_SEC=0 RESTART_WAIT_MAX_MIN=0 \
    AUTODEPLOY_CONF=/nonexistent "${EXTRA[@]}" bash "$SCRIPT" "$@" 2>&1
}
head_is() { git -C "$SB/repo" rev-parse HEAD; }
dist_is() { cat "$SB/repo/dist/index.js"; }
calls() { cat "$SB/calls.log"; }
restarts() { grep -c '^systemctl restart svc' "$SB/calls.log"; }

echo "autodeploy.sh sandbox tests"

if t noop; then setup
  out=$(run); rc=$?
  assert_eq "$rc" 0 "exits 0"
  assert_eq "$out" "" "says nothing"
  assert_not_contains "$(calls)" checkruns "does not ask GitHub"
fi

if t ci-pending; then setup
  v2=$(commit v2); echo pending > "$SB/ctl/ci"
  out=$(run)
  assert_contains "$out" "waiting for CI on ${v2:0:7}" "waits for CI"
  assert_eq "$(head_is)" "$LIVE0" "checkout unchanged"
  out=$(run)
  assert_eq "$out" "" "says it once"
  echo success > "$SB/ctl/ci"
  out=$(run)
  assert_eq "$(head_is)" "$v2" "deploys once CI passed"
fi

if t ci-failed; then setup
  v2=$(commit v2); echo failure > "$SB/ctl/ci"
  out=$(run)
  assert_contains "$out" "CI did not pass on ${v2:0:7}" "refuses"
  assert_eq "$(cat "$SB/state/failed")" "$v2" "remembers the commit"
  run >/dev/null
  assert_eq "$(grep -c checkruns "$SB/calls.log")" 1 "does not ask GitHub again"
  assert_eq "$(head_is)" "$LIVE0" "checkout unchanged"
fi

if t deploy-ok; then setup
  v2=$(commit v2)
  out=$(run); rc=$?
  assert_eq "$rc" 0 "exits 0"
  assert_contains "$out" "deployed ${v2:0:7}" "says deployed"
  assert_eq "$(head_is)" "$v2" "checkout at the new commit"
  assert_eq "$(dist_is)" v2 "dist built from it"
  assert_eq "$(restarts)" 1 "restarted once"
  assert_not_contains "$(calls)" "npm ci" "no npm ci (lockfile unchanged)"
  bak=$(find "$SB/repo" -maxdepth 1 -name "dist.bak-auto-*-${LIVE0:0:7}" | head -n 1)
  assert_eq "$(cat "$bak/index.js" 2>/dev/null)" v1 "old dist kept aside"
  assert_eq "$(git -C "$SB/repo" status --porcelain)" "" "checkout clean (backup ignored)"
fi

if t lockfile; then setup
  commit v2 lock >/dev/null
  run >/dev/null
  assert_contains "$(calls)" "npm ci" "npm ci when the lockfile changed"
fi

if t no-node-modules; then setup
  rm -rf "$SB/repo/node_modules"; commit v2 >/dev/null
  run >/dev/null
  assert_contains "$(calls)" "npm ci" "npm ci when node_modules is missing"
fi

if t build-fail; then setup
  echo v2 > "$SB/ctl/build_fail"; v2=$(commit v2)
  out=$(run); rc=$?
  assert_eq "$rc" 1 "exits 1"
  assert_contains "$out" "build of ${v2:0:7} FAILED" "says so"
  assert_eq "$(head_is)" "$LIVE0" "old commit back"
  assert_eq "$(dist_is)" v1 "old dist back"
  assert_eq "$(restarts)" 0 "not restarted"
  assert_eq "$(cat "$SB/state/failed")" "$v2" "remembers the commit"
fi

if t build-fail-lock; then setup
  echo v2 > "$SB/ctl/build_fail"; commit v2 lock >/dev/null
  run >/dev/null
  assert_eq "$(grep -c 'npm ci' "$SB/calls.log")" 2 "npm ci again for the old lockfile"
fi

if t health-fail; then setup
  echo v2 > "$SB/ctl/bad"; v2=$(commit v2)
  out=$(run); rc=$?
  assert_eq "$rc" 1 "exits 1"
  assert_contains "$out" "rolled back to ${LIVE0:0:7}" "rolls back"
  assert_eq "$(restarts)" 2 "restarted the new, then the old"
  assert_eq "$(head_is)" "$LIVE0" "old commit back"
  assert_eq "$(dist_is)" v1 "old dist back"
  assert_eq "$(cat "$SB/state/failed")" "$v2" "remembers the commit"
  run >/dev/null
  assert_eq "$(restarts)" 2 "does not try it again"
fi

if t no-tusd; then setup
  echo v2 > "$SB/ctl/notusd"; commit v2 >/dev/null
  out=$(run)
  assert_contains "$out" "rolled back" "rolls back when tusd does not run"
  assert_eq "$(dist_is)" v1 "old dist back"
fi

if t rollback-fail; then setup
  echo v > "$SB/ctl/bad"; commit v2 >/dev/null
  out=$(run)
  assert_contains "$out" "ROLLBACK FAILED" "says the rollback failed"
fi

if t busy-lock; then setup
  touch "$SB/repo/uploads/abc.lock"; v2=$(commit v2)
  out=$(run); rc=$?
  assert_eq "$rc" 0 "exits 0"
  assert_contains "$out" "not deploying ${v2:0:7} while uploads are running" "waits"
  assert_contains "$out" "1 tusd lock file" "names the lock"
  assert_eq "$(head_is)" "$LIVE0" "checkout unchanged"
  assert_eq "$(restarts)" 0 "not restarted"
  out=$(run)
  assert_eq "$out" "" "says it once"
  rm "$SB/repo/uploads/abc.lock"
  out=$(run)
  assert_contains "$out" "no upload in flight any more" "goes on when clear"
  assert_eq "$(head_is)" "$v2" "deployed"
fi

if t busy-old-lock; then setup
  touch -d '-3 days' "$SB/repo/uploads/old.lock"; commit v2 >/dev/null
  run >/dev/null
  assert_eq "$(head_is)" "$LIVE0" "a lock counts at any age"
fi

if t busy-writing; then setup
  echo "$(realpath "$SB/repo/uploads")/abc" > "$SB/ctl/writing"; commit v2 >/dev/null
  out=$(run)
  assert_contains "$out" "1 upload file(s) open for writing" "sees the write fd"
  assert_eq "$(head_is)" "$LIVE0" "checkout unchanged"
fi

if t busy-chunked; then setup
  touch "$SB/repo/uploads/chunked-abc"; commit v2 >/dev/null
  out=$(run)
  assert_contains "$out" "1 chunked/simple upload(s)" "sees a fresh chunked file"
  assert_eq "$(head_is)" "$LIVE0" "checkout unchanged"
fi

if t busy-simple; then setup
  touch "$SB/repo/uploads/simple-abc"; commit v2 >/dev/null
  run >/dev/null
  assert_eq "$(head_is)" "$LIVE0" "a fresh simple upload file counts"
fi

if t idle-chunked; then setup
  touch -d '-1 hour' "$SB/repo/uploads/chunked-abc"; v2=$(commit v2)
  run >/dev/null
  assert_eq "$(head_is)" "$v2" "an old chunked file does not block"
fi

if t busy-health; then setup
  echo 2 > "$SB/ctl/active"; commit v2 >/dev/null
  out=$(run)
  assert_contains "$out" "2 upload request(s) in flight (/health)" "reads /health"
  assert_eq "$(head_is)" "$LIVE0" "checkout unchanged"
fi

if t busy-timeout; then setup
  touch "$SB/repo/uploads/abc.lock"; v2=$(commit v2)
  echo $(( $(date +%s) - 361 * 60 )) > "$SB/state/quiet_since"
  out=$(run)
  assert_contains "$out" "deploy of ${v2:0:7} CANCELLED" "cancels"
  assert_eq "$(cat "$SB/state/cancelled")" "$v2" "remembers it"
  rm "$SB/repo/uploads/abc.lock"
  out=$(run)
  assert_eq "$(head_is)" "$LIVE0" "not deployed later on its own"
  v3=$(commit v3)
  run >/dev/null
  assert_eq "$(head_is)" "$v3" "the next merge deploys"
fi

if t force; then setup
  touch "$SB/repo/uploads/abc.lock"; v2=$(commit v2)
  echo "$v2" > "$SB/state/cancelled"; touch "$SB/state/force"
  out=$(run)
  assert_contains "$out" "force file found" "says so"
  assert_eq "$(head_is)" "$v2" "deploys despite the upload"
  assert_eq "$(test -e "$SB/state/force" && echo left || echo gone)" gone "force file used up"
fi

if t busy-during-build; then setup
  touch "$SB/ctl/lock_during_build"; commit v2 >/dev/null
  out=$(run); rc=$?
  assert_eq "$rc" 0 "exits 0"
  assert_contains "$out" "without a restart" "puts it back"
  assert_eq "$(head_is)" "$LIVE0" "old commit back"
  assert_eq "$(dist_is)" v1 "old dist back"
  assert_eq "$(restarts)" 0 "not restarted"
  assert_eq "$(test -e "$SB/state/failed" && echo yes || echo no)" no "not marked failed"
fi

if t dirty; then setup
  echo local >> "$SB/repo/src/index.ts"; commit v2 >/dev/null
  out=$(run)
  assert_contains "$out" "have local changes" "refuses"
  assert_eq "$(head_is)" "$LIVE0" "checkout unchanged"
  out=$(run)
  assert_eq "$out" "" "says it once"
fi

if t not-ancestor; then setup
  echo local > "$SB/repo/src/index.ts"
  git -C "$SB/repo" "${GIT_ID[@]}" commit -qam local
  commit v2 >/dev/null
  out=$(run)
  assert_contains "$out" "is not an ancestor" "refuses"
  assert_eq "$(restarts)" 0 "not restarted"
fi

if t no-upload-dir; then setup
  rmdir "$SB/repo/uploads"; commit v2 >/dev/null
  out=$(run)
  assert_contains "$out" "uploads can't be checked" "refuses"
  assert_eq "$(head_is)" "$LIVE0" "checkout unchanged"
fi

if t api-down; then setup
  touch "$SB/ctl/api_down"; commit v2 >/dev/null
  out=$(run); rc=$?
  assert_eq "$rc" 0 "exits 0"
  assert_contains "$out" "GitHub API unreachable" "says so"
  assert_eq "$(head_is)" "$LIVE0" "checkout unchanged"
fi

if t notify; then setup
  echo "https://discord.invalid/api/webhooks/1/SECRET-PART" > "$SB/hook.url"
  cp "$SB/hook.url" "$SB/webhook"; chmod 600 "$SB/webhook"
  EXTRA=(NOTIFY_WEBHOOK_FILE="$SB/webhook")
  v2=$(commit v2)
  out=$(run)
  assert_contains "$(calls)" "notify hook=match" "posts to the webhook"
  assert_contains "$(calls)" "deployed ${v2:0:7}" "with the result"
  assert_not_contains "$out$(calls)" "SECRET-PART" "never prints the webhook URL"
fi

if t prune; then setup
  EXTRA=(KEEP_BACKUPS=1)
  for v in v2 v3 v4; do commit "$v" >/dev/null; run >/dev/null; done
  assert_eq "$(dist_is)" v4 "deployed three times"
  assert_eq "$(find "$SB/repo" -maxdepth 1 -name 'dist.bak-auto-*' | wc -l)" 1 "keeps KEEP_BACKUPS copies"
fi

if t check; then setup
  v2=$(commit v2)
  touch "$SB/repo/uploads/abc.lock"
  out=$(run --check); rc=$?
  assert_eq "$rc" 0 "exits 0"
  assert_contains "$out" "on master at ${LIVE0:0:7}" "names the running commit"
  assert_contains "$out" "github:    master at ${v2:0:7}" "names the GitHub commit"
  assert_contains "$out" "ci-ok now: completed / success" "reads the CI check"
  assert_contains "$out" "uploads:   busy: 1 tusd lock file" "reports the upload gate"
  assert_eq "$(head_is)" "$LIVE0" "deploys nothing"
  assert_eq "$(ls "$SB/state")" "" "writes no state"
  assert_not_contains "$(calls)" "systemctl restart" "restarts nothing"
  echo local >> "$SB/repo/src/index.ts"
  out=$(run --check); rc=$?
  assert_eq "$rc" 1 "exits 1 when a deploy would be refused"
  assert_contains "$out" "LOCAL CHANGES" "names the reason"
fi

if t config; then setup
  out=$(env -u REPO_DIR PATH="$SB/bin:$PATH" SERVICE=svc AUTODEPLOY_CONF=/nonexistent bash "$SCRIPT" 2>&1); rc=$?
  assert_eq "$rc" 1 "exits 1 without REPO_DIR"
  assert_contains "$out" "set REPO_DIR" "says what is missing"
  out=$(env PATH="$SB/bin:$PATH" bash "$SCRIPT" --bogus 2>&1); rc=$?
  assert_eq "$rc" 2 "unknown option: exit 2"
  printf 'REPO_DIR=%s\nSERVICE=svc\nHEALTH_URL=http://127.0.0.1:9/health\nREPO_URL=%s\nGITHUB_API=http://api.invalid\nSTATE_DIR=%s\n' \
    "$SB/repo" "$SB/origin.git" "$SB/state" > "$SB/conf"; chmod 644 "$SB/conf"
  out=$(env PATH="$SB/bin:$PATH" AUTODEPLOY_CONF="$SB/conf" bash "$SCRIPT" --check 2>&1); rc=$?
  assert_eq "$rc" 0 "reads the settings file by hand"
  assert_contains "$out" "checkout:  $SB/repo" "with its values"
  chmod 664 "$SB/conf"
  out=$(env PATH="$SB/bin:$PATH" AUTODEPLOY_CONF="$SB/conf" bash "$SCRIPT" --check 2>&1); rc=$?
  assert_contains "$out" "ignoring $SB/conf" "refuses a settings file others can write"
fi

echo
echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
