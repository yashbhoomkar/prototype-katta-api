# Deploying the prototype API

Why this file exists: the deploy is a GitHub Actions workflow, and this explains what it does and what it needs.

- `.github/workflows/ci.yml` runs `npm ci`, `npm test` and a syntax check on every pull request and push to `main`.
- `.github/workflows/deploy.yml` runs on push to `main` (paths `backend/**`, `content/**`, the workflow) and by hand
  (Actions, Run workflow). It tests, then deploys over SSH to the VPS that serves `prototype-api.katta.cc`.

## What the deploy does on the server

| Thing | Where |
|---|---|
| Code (checkout of `main`, reset to the tested commit, `npm ci --omit=dev` in `backend/`) | `/opt/prototype-katta` |
| Content releases (copy of `content/`; five newest kept; `current` points at the live one) | `/var/lib/prototype-katta/content` |
| Settings, rebuilt from GitHub every deploy | `/etc/prototype-katta/api.env` |
| Session secret kept when GitHub has none | `/etc/prototype-katta/session.secret` |
| Service (port 5200) | `prototype-katta-api` |

`api.env` holds `GOOGLE_CLIENT_ID`, `MONGODB_URI`, `SESSION_SECRET`, `FRONTEND_ORIGIN`, `SIGNIN_REQUIRED` (default 0),
`ACCOUNTS_DB` (default `techkatta_v2`; the live prototype's users stay in techkatta_proto; they are copied over in a later migration), `NODE_ENV=production`, `PORT=5200`, `CONTENT_DIR`, `PROBLEMS_DIR`, `JUDGES_DIR`, `SOLUTIONS_DIR` and `SITE_FILE` (`.../current/articles`, `.../current/problems`, `.../current/judges`, `.../current/solutions`, `.../current/site.json`, so a rollback restores all content) and
`RELEASE_NAME` (shown by `/health`). **One-time after the deploy that adds the solution mark:** the Accepted-marks index on `submissions` gained a last key (`solvedWithSolution`), so Mongoose builds a new `userId_1_verdict_1_problem_1_finishedAt_1_solvedWithSolution_1` beside the old `userId_1_verdict_1_problem_1_finishedAt_1`; once the API is up, drop the old one (`db.submissions.dropIndex('userId_1_verdict_1_problem_1_finishedAt_1')`), because the new one serves every read it did. The old `AI_*` settings are gone; nothing reads them. Of the old `JUDGE_*` settings only `JUDGE_WORKERS` is read again (below), and
`JUDGE_SOCKET_DIR` is new. `AUTH_DISABLED` (exactly `renovate`, only in the renovate deploy's `api.env`; never in the prototype's or production's) runs signed-in-only routes as the test user `katta-test`.

**Service entry.** The unit already on the server runs `node backend/src/server.js`, which no longer exists. The deploy
writes a systemd drop-in (`prototype.conf`, with the same `sudo` it always used) that clears `ExecStart` and sets
`/usr/bin/node /opt/prototype-katta/backend/server.js`. A drop-in works whether the unit is old or new and leaves the
unit file alone, so there is no edit to undo.

**One process only.** The service runs a single Node process, and the API assumes it: at startup it settles every
pending account deletion at once, because no other process can be partway through one. Running two at the same time
(a second manual start, or a future cluster) needs that startup step to keep a minimum age first.

**Health check and rollback.** After restart the deploy polls `http://127.0.0.1:5200/health` for up to 30 s and requires
`"release":"<this release>"`. On failure it resets the code to the previous commit, reinstalls, points `current` at the
previous release and restores the previous `api.env` and drop-in, then restarts and checks again.

Nginx and the Cloudflare certificate are not managed here; they were set up by the earlier deploy and stay as they are.

**Client IP behind nginx and Cloudflare (needed by `POST /v1/simulate`).** The simulate route has a limiter of 60 runs a minute
keyed by the client's IP. The API trusts one proxy, set by `TRUST_PROXY` (default `loopback`, because nginx runs on this host), and
reads the client address from `X-Forwarded-For`. So the nginx site for `prototype-api.katta.cc` must:

- send the header: `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`
- because Cloudflare sits in front, make nginx see the real visitor and not a Cloudflare address. Restore it from
  `CF-Connecting-IP`: `real_ip_header CF-Connecting-IP;` plus a `set_real_ip_from <range>;` line for each of Cloudflare's published
  ranges (`https://www.cloudflare.com/ips/`, kept up to date), so the header is only believed when it comes from Cloudflare.

Without the first, every visitor is one address (127.0.0.1) and shares one bucket; without the second, every visitor is a Cloudflare
address, so visitors behind the same Cloudflare node share one. This deploy does not change nginx; set both by hand on the server.
In production the API logs one warning (`nginx must send X-Forwarded-For`) the first time a request arrives from loopback with no `X-Forwarded-For`; if you see it in the logs, the first line is missing. A second one-time warning (`req.ip differs from CF-Connecting-IP`) means nginx sends the header but does not restore the visitor IP from `CF-Connecting-IP`, so the `real_ip_header` and `set_real_ip_from` lines are missing or wrong.
`TRUST_PROXY` is only needed in `api.env` if the setup changes (a number is a count of proxies; `false` turns trust off).

## Before the first deploy

- Create a GitHub environment named `production` (Settings, Environments) with "Deployment branches: main only", and
  move the secrets `VPS_SSH_KEY` and `MONGODB_URI` (and `SESSION_SECRET` if used) into it. The deploy job runs in that
  environment and only on `main`, so no other branch can read them.
- Secrets: `VPS_SSH_KEY`, `MONGODB_URI`; optional `SESSION_SECRET`.
- Variables (all optional): `VPS_HOST`, `VPS_USER`, `VPS_FINGERPRINT`, `GOOGLE_CLIENT_ID`, `FRONTEND_ORIGIN`,
  `ACCOUNTS_DB`, `SIGNIN_REQUIRED`, `JUDGE_WORKERS`. Delete leftover `AI_*` variables; they are ignored.
- If a variable `SIGNIN_REQUIRED` is already set to 1, the API will require sign-in; set it to 0 for open articles.

## Judge runner (the sandbox for reader code; the renovate deploy installs and restarts it)

Why this section exists: `docs/JUDGE.md` section 6.1 runs the reader's code in separate processes, `judge-runner@1` (and
`@2`), so the boundary is the operating system and not the interpreter. `ops/judge-runner@.service` is the systemd
template unit for them, with every directive of that section: its own user, no secrets (no `EnvironmentFile`), no network
(`PrivateNetwork=yes`, `IPAddressDeny=any`), a read-only file system, a system-call filter, and per-instance `MemoryMax=`
and `CPUQuota=`. Each instance listens on `/run/judge-runner/<n>/sock` (mode 0660, group shared with the API's user).

The API (step 4) hands each Submit to an idle instance over that socket: `JUDGE_WORKERS` (default 1, at most 2) says how many
instances it uses, and `JUDGE_SOCKET_DIR` (default `/run/judge-runner`) where systemd makes their directories, so instance
`n` is `<dir>/<n>/sock`. With no runner running a Submit is not lost: the API tries each submission twice, and then the
reader sees Judge Error ("please submit again"). Enable as many instances as `JUDGE_WORKERS` says.

The renovate deploy (`.github/workflows/deploy-renovate.yml`) does all of this on every run, and every step is idempotent
(it skips what already exists), so Submit works on the renovate server with no hand work:

1. creates the group `judge-socket` and the user `judge-runner` (system, no home, no shell) when missing;
2. adds the API's user (`techkatta`) to `judge-socket`, and writes `SupplementaryGroups=judge-socket` into the API's
   systemd drop-in, which is what takes effect at the next restart of the API (so the first deploy works too);
3. installs `ops/judge-runner@.service` as `/etc/systemd/system/judge-runner@.service` with the code path rewritten from
   `/opt/prototype-katta/` to the app folder (`/opt/prototype-renovate/`), only when the file differs, then
   `daemon-reload`;
4. enables and restarts `judge-runner@1` (up to `JUDGE_WORKERS`, set once in the workflow and written to `api.env`) after
   every checkout, so the runner always runs the same commit as the API, and waits up to 30 s for its socket and for its
   mode 0660. Whether the API can use the socket is proved by the API itself: `/health` carries
   `judge: { runners, reachable }` (a connect-and-close to each socket, cached for a few seconds, no database call), and the
   deploy's health wait requires `reachable == runners` when `JUDGE_WORKERS` > 0. A runner that does not come up, or that the
   API cannot reach, fails the deploy (it prints the `/health` answer, `namei -lm` of the socket and the runner's journal)
   and rolls it back (the previous code is checked out and the runners are restarted on it).

The deploy runs as the SSH user with `sudo -n`; that user's sudo rights must allow `groupadd`, `useradd`, `usermod`,
`install`, `cmp`, `systemctl` for these units and `journalctl`. The runner reads the code under the app folder as its own
user, so that folder and `node_modules` must stay world-readable (the default). To set up by hand (another server), the
same steps are:

```
groupadd --system judge-socket
useradd --system --no-create-home --shell /usr/sbin/nologin --gid judge-socket judge-runner
usermod -aG judge-socket <the API's user>      # plus SupplementaryGroups=judge-socket in its unit, for the next restart
sed 's#/opt/prototype-katta/#<the app folder>/#g' ops/judge-runner@.service > /etc/systemd/system/judge-runner@.service
systemctl daemon-reload && systemctl enable --now judge-runner@1
```

Check the unit with `systemd-analyze security judge-runner@1` (the exposure should read SAFE; the one mark against it,
`UMask=`, is the group-writable socket the API needs). `backend/test/judgeRunner.test.js` checks that every directive of
6.1 is still in the file. Python's allowed modules run inside Pyodide, which `npm ci --omit=dev` installs into
`backend/node_modules/pyodide` (pinned to an exact version; the runner loads it from there and never from the network).

## syscode API

Why this section exists: `.github/workflows/deploy-syscode.yml` puts `claude/local-workspace` on a second API on the same
server, one where Google sign-in stays required for personal data.

| Thing | Value |
|---|---|
| Address | `https://syscode-api.katta.cc` |
| Service and port | `prototype-syscode-api`, 5400 |
| Code | `/opt/prototype-syscode` |
| Content releases | `/var/lib/prototype-syscode/content` |
| Settings and TLS key | `/etc/prototype-syscode` |
| Nginx site | `syscode-api` |
| Database | `techkatta_syscode` |

It runs on push to that branch (backend, content, its certificate, the runner's unit, the workflow) and by hand. The mechanics are the renovate
deploy's (release folders, env file, drop-in, health wait, rollback, certificate, Nginx site). What differs, and why:

- `AUTH_DISABLED` is not set: personal data needs Google sign-in, which is the reason this API exists apart from renovate.
  `SIGNIN_REQUIRED=0` only leaves articles open.
- `SESSION_SECRET` is not passed from GitHub: the server makes and keeps its own, so no secret is shared with another API.
- LLD Submit has its own judge runner (below), never renovate's: without it `JUDGE_SOCKET_DIR` is
  `/var/lib/prototype-syscode/no-runner` (never created), so the API cannot reach the renovate runners in `/run/judge-runner`.
- A run stops before changing the server if the service is not running and less than 400 MB of memory is available, because
  production shares this 2 GB server.

The owner sets three things:

1. A proxied (orange cloud) DNS record for `syscode-api.katta.cc` pointing at the server.
2. A Cloudflare Origin certificate made from the "syscode-api CSR" notice of a run (base64 of the request), committed as
   `ops/syscode-api-origin.pem`. Until then Nginx uses a self-signed stand-in.
3. `https://syscode.katta.cc` and `https://prototype.katta.cc` as authorised JavaScript origins of the Google client.

## syscode judge runner

Why this section exists: syscode needs its own sandbox for reader code on the shared 2 GB server, and
`deploy-syscode.yml` installs, checks and removes it (31-SYSCODE-PLAN step L7). `ops/syscode-judge-runner@.service` has the sandbox directives of
`ops/judge-runner@.service` (a test fails when they differ), its own user `syscode-judge-runner`, group
`syscode-judge-socket` and socket `/run/syscode-judge-runner/<n>/sock`, and shares nothing with the renovate runners. With
`JUDGE_CHILD=1` each Submit runs in a child process, so the memory returns to the server afterwards: the runner stays
small when idle. `MemoryMax=640M`, no swap, a low CPU weight. A kill for memory takes the child only (`OOMPolicy=continue`
and the child's `oom_score_adj`), and that Submit ends as Judge Error.

The API's deploy comes first and never fails because of the runner. After it, with the job setting `LLD_RUNNER: 'on'`, the
runner ends either installed and healthy, or completely off with a warning in the run:

1. Runner not running yet: with less than 700 MB of memory available (or unreadable) nothing is installed.
2. Creates the group `syscode-judge-socket` and the user `syscode-judge-runner` (system, no home, no shell). The API's user is
   **not** added to the group (the other APIs run as the same user): only the syscode API's drop-in gets
   `SupplementaryGroups=syscode-judge-socket`.
3. Installs the unit, `daemon-reload`, enables and restarts `syscode-judge-runner@1` (on every deploy, so it runs the new code).
4. Sets `JUDGE_SOCKET_DIR=/run/syscode-judge-runner` and `JUDGE_WORKERS=1` in the API's settings and restarts the API. A runner
   that is already up stays wired through the API's own restart.
5. Requires `judge: { runners: 1, reachable: 1 }` in `/health` within 30 s, and production (5000) and renovate (5300) answering
   `/health` as before, renovate with no fewer reachable runners. Otherwise the runner is taken off and the API restarted
   without it.
6. Logs the memory available before and after, the runner's memory and the three `/health` answers.

To remove it: set `LLD_RUNNER: 'off'` in the workflow and run it. By hand, in this order: put `JUDGE_SOCKET_DIR` back to the
never-created folder, remove `JUDGE_WORKERS` and the `SupplementaryGroups=` line, `daemon-reload`, restart the API, then
`systemctl disable --now syscode-judge-runner@1`, delete `/etc/systemd/system/syscode-judge-runner@.service`,
`daemon-reload`, `userdel syscode-judge-runner` and `groupdel syscode-judge-socket`.

## syscode C++ compiler

Compiles the C++ of an LLD design (`backend/compiler/`), for Run and Submit. Only the syscode API reaches it, through
`/run/syscode-judge-compiler/sock`; the runner gets finished programs and never the compiler.

- **Two switches in `deploy-syscode.yml`.** `LLD_CPP: 'on'` installs the service. `LLD_LANGUAGES` opens C++ to readers: `python`
  or `python,cpp` (now, the owner's decision of 2026-12-26). Setting it back to `python` hides C++ and keeps every draft.
- **What a deploy does.** Nothing is installed with less than 700 MB of memory available or, for the first time, less than 1700 MB of
  disk free (310 MB download, 320 MB compiler, 1 GB that stays). Then: download the version named in
  `backend/judge2/lld/cpp/toolchain.js` and check its checksum, install and restart the unit, attack it
  (`backend/compiler/wallCheck.js`), and tell the API. If any step fails the service is taken off with a warning and the API and the
  Python judge go on.
- **What it can reach.** Its file system is empty but for the compiler, our library, its socket and its cache; no network; 400 MB.
- **On the server.** Unit `syscode-judge-compiler`, user of the same name, group `syscode-judge-socket` (the runner's), compiler in
  `/var/lib/prototype-syscode/cpp`, cache of at most 200 MB in `/var/cache/syscode-judge-compiler` (safe to delete at any time).
- **Look at it.** `systemctl status syscode-judge-compiler`; `journalctl -u syscode-judge-compiler` holds no reader's code.
- **Remove it.** `LLD_CPP: 'off'` and deploy. The compiler's 320 MB stay for the next time; to free them, delete
  `/var/lib/prototype-syscode/cpp` by hand.
