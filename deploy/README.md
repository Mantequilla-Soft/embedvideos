# Auto-deploy

A box that runs the upload service can deploy itself. A systemd timer looks at
GitHub every 2 minutes. When `master` has a new commit whose `ci-ok` check passed,
it builds that commit and restarts the service, but never while an upload is in
flight. Nothing is pushed to the box: no SSH key and no secret in GitHub. The
repository is public, so the box fetches over HTTPS and reads the check from the
public API.

## Install (once per box)

You need:

- the service running from a git checkout of this repository, on `master`,
  without local changes to tracked files;
- that checkout owned by the user the service runs as (not root): deploys build
  as that user;
- a systemd unit that starts the service;
- `git`, `curl`, `jq`, `lsof` and `flock` (Debian/Ubuntu: `apt install git curl jq lsof util-linux`).

Then, as root, from the checkout:

```bash
cd /path/to/embedvideos
sudo deploy/install-autodeploy.sh
```

The installer:

1. finds the systemd unit that runs this checkout, the port where its `/health`
   answers and the upload dir tusd was started with. When it can't, pass
   `--service <unit>` or `--health-url <url>`, or name another checkout as the
   last argument;
2. writes `/etc/default/embedvideos-autodeploy` when it doesn't exist yet. It is
   kept on re-runs: edit it by hand. All settings are listed in
   [autodeploy.env.example](autodeploy.env.example);
3. installs `deploy/autodeploy.sh` as `/usr/local/sbin/embedvideos-autodeploy`
   (root, 755), plus `embedvideos-autodeploy.service` and `.timer`;
4. enables the timer and runs one read-only check (`embedvideos-autodeploy --check`).

It refuses to run without root, on a checkout owned by root, on a branch other
than `master` or with local changes. Running it again is safe.

Discord messages for deployed, failed and rolled-back deploys are optional. Put
a webhook URL on the first line of a file only root can read (mode 600) and pass
`--webhook-file /path/to/that/file`, or add `NOTIFY_WEBHOOK_FILE=` to the
settings. The URL never appears in the settings, the log or a command line.

The first tick after install deploys `master` right away if the checkout is
behind it.

## What a deploy does

Each tick checks once and exits:

1. `git fetch` of `master` over HTTPS. Nothing to do when the checkout is already
   there, or when that commit failed or was cancelled before.
2. Refuses (logged once) when the checkout has local changes to tracked files,
   holds commits that aren't on `master`, or the upload dir is missing.
3. Waits until the `ci-ok` check of that exact commit has passed. A failed check
   means the commit is skipped.
4. Waits until no upload is in flight (see below).
5. Copies `dist/` to `dist.bak-auto-<time>-<old commit>` (the last 3 are kept),
   fast-forwards, runs `npm ci` when `package-lock.json` changed, then
   `npm run build`. git and npm run as the checkout's owner with a clean
   environment; nothing from the repository runs as root.
6. Checks the uploads again. One may have started during the build: then it
   waits up to `RESTART_WAIT_MAX_MIN` (15) minutes. If one is still running,
   it puts the old commit and `dist/` back and tries again on the next tick.
7. Restarts the unit. It is healthy when `/health` answers twice, 10 s apart,
   the unit is active and tusd runs.

A failed build puts the old commit, `node_modules` and `dist/` back without a
restart. A failed health check puts them back and restarts the old version.
Either way the commit is marked failed and is not tried again; the next merge is.

## Upload gate

A restart stops tusd and every upload in flight with it. The service counts as
busy while any of these holds:

- a tusd `*.lock` file is in the upload dir, at any age (tusd writes it when an
  upload starts, so an age limit would miss long uploads);
- the service or its tusd child has a file in the upload dir open for writing
  (tus and simple uploads);
- a `chunked-*` or `simple-*` file there changed in the last `CHUNK_ACTIVE_MIN`
  (5) minutes (the chunked path opens and closes its file for each chunk, so
  only the change time shows it);
- `/health` reports `activeUploads` above 0.

While busy, the deploy waits, checking once per tick, for up to
`UPLOAD_WAIT_MAX_MIN` (360) minutes. Then the deploy of that commit is cancelled.
That usually means something is stuck, for example a lock left behind: the log
line says which signal it was. The next merge starts a fresh wait.

## Day to day

| | |
|---|---|
| Watch | `journalctl -u embedvideos-autodeploy -f` |
| Where it stands (read-only) | `sudo embedvideos-autodeploy --check` |
| Run a tick now | `sudo systemctl start embedvideos-autodeploy` |
| Pause / resume | `sudo systemctl stop embedvideos-autodeploy.timer` / `start` |
| Turn off | `sudo systemctl disable --now embedvideos-autodeploy.timer` |
| Deploy a cancelled commit now, uploads or not | `sudo touch /var/lib/embedvideos-autodeploy/force` |
| Retry a failed commit after re-running its CI | `sudo rm /var/lib/embedvideos-autodeploy/failed` |
| Roll back by hand | `systemctl stop` the timer, `git reset --hard <commit>` as the owner, copy a `dist.bak-auto-*` back to `dist/`, restart the unit |

Changes to `deploy/autodeploy.sh` reach a box only when you run the installer
again; a deploy never replaces the installed copy.

## Tests

```bash
bash deploy/test-autodeploy.sh           # the deployer, in a sandbox
bash deploy/test-install-autodeploy.sh   # the installer, in a sandbox
```

Both use a local git origin and stubs for GitHub, npm, systemd and the upload
signals, and touch nothing on the machine. CI runs them, plus `bash -n` and
`shellcheck` on every script, in the `deploy-scripts` job. The `ci-ok` job
passes only when every other job did, and it is the check a box waits for.
