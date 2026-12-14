#!/usr/bin/env bash
# Tests for deploy/install-autodeploy.sh, in a sandbox: it installs under a
# temporary prefix (AUTODEPLOY_INSTALL_PREFIX), with stubs for systemctl, ss,
# curl, pgrep, ps and lsof. Nothing touches the box it runs on.
#
#   bash deploy/test-install-autodeploy.sh
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ONLY="${1:-}"
ROOT=$(mktemp -d); trap 'rm -rf "$ROOT"' EXIT
PASS=0; FAIL=0; CASE=
GIT_ID=(-c user.name=test -c user.email=test@example.invalid)
NAME=embedvideos-autodeploy

ok()  { PASS=$((PASS+1)); echo "  ok    $CASE: $1"; }
bad() { FAIL=$((FAIL+1)); echo "  FAIL  $CASE: $1"; }
assert_eq() { if [ "$1" = "$2" ]; then ok "$3"; else bad "$3 (got '$1', want '$2')"; fi; }
assert_contains() { if grep -qF -- "$2" <<<"$1"; then ok "$3"; else bad "$3 (missing '$2')"; fi; }
assert_not_contains() { if grep -qF -- "$2" <<<"$1"; then bad "$3 (found '$2')"; else ok "$3"; fi; }
want() { [ -z "$ONLY" ] || [[ "$1" == *"$ONLY"* ]]; }
t() { CASE=$1; want "$1"; }

stub() { { echo '#!/usr/bin/env bash'; echo "SB=$SB"; cat; } > "$SB/bin/$1"; chmod +x "$SB/bin/$1"; }

setup() {
  SB=$(mktemp -d "$ROOT/sb.XXXX")
  mkdir -p "$SB"/{bin,ctl,prefix,state}
  : > "$SB/calls.log"
  git init -q --bare -b master "$SB/origin.git"
  git clone -q "$SB/origin.git" "$SB/dev" 2>/dev/null
  git -C "$SB/dev" checkout -q -b master
  mkdir -p "$SB/dev/src" "$SB/dev/deploy"
  echo v1 > "$SB/dev/src/index.ts"
  cp "$HERE/autodeploy.sh" "$HERE/install-autodeploy.sh" "$HERE/$NAME.service" "$HERE/$NAME.timer" "$SB/dev/deploy/"
  printf 'node_modules/\ndist/\nuploads/\n' > "$SB/dev/.gitignore"
  git -C "$SB/dev" add -A; git -C "$SB/dev" "${GIT_ID[@]}" commit -qm v1
  git -C "$SB/dev" push -q origin master
  git clone -q -b master "$SB/origin.git" "$SB/repo"
  REPO=$(cd "$SB/repo" && pwd)
  mkdir -p "$REPO/uploads" "$REPO/dist"
  echo "svc.service loaded active running Upload service" > "$SB/ctl/units"
  echo "other.service loaded active running Something else" >> "$SB/ctl/units"
  printf 'Id=svc.service\nWorkingDirectory=%s\nExecStart={ path=/usr/bin/node ; argv[]=/usr/bin/node dist/index.js ; }\n\nId=other.service\nWorkingDirectory=/srv/other\nExecStart={ path=/bin/true ; }\n' "$REPO" > "$SB/ctl/show"
  echo "$REPO/uploads" > "$SB/ctl/updir"

  stub systemctl <<'EOF'
case "$1" in
  list-units) cat "$SB/ctl/units" ;;
  show)
    case "$2 $3" in
      "-p MainPID") echo 4242 ;;
      "-p User") id -un ;;
      "-p ExecStart") echo "{ path=$SB/bin/node ; argv[]=$SB/bin/node dist/index.js ; }" ;;
      *) cat "$SB/ctl/show" ;;
    esac ;;
  cat) grep -q "^$2 " "$SB/ctl/units" ;;
  is-active) echo active ;;
  *) echo "systemctl $*" >> "$SB/calls.log" ;;
esac
EOF
  stub ss <<'EOF'
echo 'LISTEN 0 511 127.0.0.1:1081 0.0.0.0:* users:(("tusd",pid=4243,fd=3))'
echo 'LISTEN 0 511 *:3456 *:* users:(("node",pid=4242,fd=20))'
echo 'LISTEN 0 511 *:3457 *:* users:(("node",pid=4242,fd=21))'
EOF
  stub curl <<'EOF'
url=
for a in "$@"; do case "$a" in http*) url=$a ;; esac; done
case "$url" in
  *:3456/health) echo '{"status":"ok"}' ;;
  *:3457/health) echo '{"status":"ok","activeUploads":0}' ;;
  */check-runs*) echo '{"check_runs":[{"status":"completed","conclusion":"success","started_at":"1"}]}' ;;
  *) exit 7 ;;
esac
EOF
  stub pgrep <<'EOF'
[ "${3:-}" = -x ] && { echo 4243; exit 0; }
echo 4243
EOF
  stub ps <<'EOF'
echo "/x/bin/tusd --host 127.0.0.1 --upload-dir $(cat "$SB/ctl/updir") --max-size 1"
EOF
  stub lsof <<<'exit 0'
  stub node <<<'exit 0'
}

run() {
  env PATH="$SB/bin:$PATH" AUTODEPLOY_INSTALL_PREFIX="$SB/prefix" STATE_DIR="$SB/state" \
    REPO_URL="$SB/origin.git" GITHUB_API=http://api.invalid \
    bash "$REPO/deploy/install-autodeploy.sh" "$@" 2>&1
}
conf() { cat "$SB/prefix/etc/default/$NAME" 2>/dev/null; }

echo "install-autodeploy.sh sandbox tests"

if t fresh; then setup
  out=$(run); rc=$?
  assert_eq "$rc" 0 "exits 0"
  assert_contains "$(conf)" "REPO_DIR=$REPO" "settings name the checkout"
  assert_contains "$(conf)" "SERVICE=svc.service" "finds the unit by its WorkingDirectory"
  assert_contains "$(conf)" "HEALTH_URL=http://127.0.0.1:3457/health" "finds the port whose /health is the upload service's"
  assert_not_contains "$(conf)" "UPLOAD_DIR=" "no UPLOAD_DIR when tusd uses the default"
  assert_contains "$(conf)" "#NOTIFY_WEBHOOK_FILE=" "webhook only as a commented hint"
  assert_eq "$(stat -c %a "$SB/prefix/usr/local/sbin/$NAME")" 755 "deployer installed, mode 755"
  assert_eq "$(cmp -s "$HERE/autodeploy.sh" "$SB/prefix/usr/local/sbin/$NAME" && echo same)" same "installed copy = deploy/autodeploy.sh"
  assert_eq "$(stat -c %a "$SB/prefix/etc/systemd/system/$NAME.timer")" 644 "timer unit installed"
  assert_contains "$(cat "$SB/calls.log")" "systemctl daemon-reload" "reloads systemd"
  assert_contains "$(cat "$SB/calls.log")" "systemctl enable --now $NAME.timer" "enables the timer"
  assert_contains "$out" "nothing to deploy" "runs the read-only check"
  assert_contains "$out" "uploads:   none in flight" "check reports the upload gate"
  assert_contains "$out" "journalctl -u $NAME -f" "says how to watch"
  assert_eq "$(ls "$SB/state")" "" "check wrote no state"
fi

if t rerun-keeps; then setup
  run >/dev/null
  echo "# mine" >> "$SB/prefix/etc/default/$NAME"
  out=$(run --service other.service); rc=$?
  assert_eq "$rc" 0 "exits 0"
  assert_contains "$out" "kept the existing file" "says so"
  assert_contains "$(conf)" "# mine" "hand edits survive"
  assert_contains "$(conf)" "SERVICE=svc.service" "settings unchanged"
fi

if t upload-dir; then setup
  echo /data/uploads > "$SB/ctl/updir"
  run >/dev/null
  assert_contains "$(conf)" "UPLOAD_DIR=/data/uploads" "takes the upload dir tusd runs with"
fi

if t webhook; then setup
  out=$(run --webhook-file /etc/hook.url)
  assert_contains "$(conf)" "NOTIFY_WEBHOOK_FILE=/etc/hook.url" "names the file"
  assert_contains "$out" "does not exist yet" "notes the missing file"
fi

if t dirty; then setup
  echo local >> "$REPO/src/index.ts"
  out=$(run); rc=$?
  assert_eq "$rc" 1 "exits 1"
  assert_contains "$out" "local changes" "refuses"
  assert_eq "$(conf)" "" "installs nothing"
fi

if t branch; then setup
  git -C "$REPO" checkout -q -b other
  out=$(run); rc=$?
  assert_eq "$rc" 1 "exits 1"
  assert_contains "$out" "not master" "refuses another branch"
fi

if t ambiguous; then setup
  printf 'Id=svc.service\nWorkingDirectory=%s\n\nId=svc2.service\nWorkingDirectory=%s\n' "$REPO" "$REPO" > "$SB/ctl/show"
  echo "svc2.service loaded active running Second" >> "$SB/ctl/units"
  out=$(run); rc=$?
  assert_eq "$rc" 1 "exits 1"
  assert_contains "$out" "Pass --service" "asks for --service"
  out=$(run --service svc2.service); rc=$?
  assert_eq "$rc" 0 "--service settles it"
  assert_contains "$(conf)" "SERVICE=svc2.service" "uses it"
fi

if t no-unit; then setup
  printf 'Id=other.service\nWorkingDirectory=/srv/other\n' > "$SB/ctl/show"
  out=$(run); rc=$?
  assert_eq "$rc" 1 "exits 1"
  assert_contains "$out" "no systemd unit runs" "says so"
fi

if t unknown-unit; then setup
  out=$(run --service nope.service); rc=$?
  assert_eq "$rc" 1 "exits 1"
  assert_contains "$out" "no systemd unit nope.service" "says so"
fi

if t root; then setup
  if [ "$(id -u)" -eq 0 ]; then
    ok "skipped: running as root"
  else
    out=$(env PATH="$SB/bin:$PATH" bash "$REPO/deploy/install-autodeploy.sh" 2>&1); rc=$?
    assert_eq "$rc" 1 "exits 1"
    assert_contains "$out" "run it as root" "refuses without root"
  fi
fi

echo
echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
