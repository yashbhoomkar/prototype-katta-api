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
`ACCOUNTS_DB` (default `techkatta_v2`; the live prototype's users stay in techkatta_proto; they are copied over in a later migration), `NODE_ENV=production`, `PORT=5200`, `CONTENT_DIR`, `PROBLEMS_DIR`, `JUDGES_DIR` and `SITE_FILE` (`.../current/articles`, `.../current/problems`, `.../current/judges`, `.../current/site.json`, so a rollback restores all content) and
`RELEASE_NAME` (shown by `/health`). The old `AI_*` settings are gone; nothing reads them. Of the old `JUDGE_*` settings only `JUDGE_WORKERS` is read again (below), and
`JUDGE_SOCKET_DIR` is new.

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

## Judge runner (the sandbox for reader code; the API now talks to it, the deploy does not install it yet)

Why this section exists: `docs/JUDGE.md` section 6.1 runs the reader's code in separate processes, `judge-runner@1` (and
`@2`), so the boundary is the operating system and not the interpreter. `ops/judge-runner@.service` is the systemd
template unit for them, with every directive of that section: its own user, no secrets (no `EnvironmentFile`), no network
(`PrivateNetwork=yes`, `IPAddressDeny=any`), a read-only file system, a system-call filter, and per-instance `MemoryMax=`
and `CPUQuota=`. Each instance listens on `/run/judge-runner/<n>/sock` (mode 0660, group shared with the API's user).

The API (step 4) hands each Submit to an idle instance over that socket: `JUDGE_WORKERS` (default 1, at most 2) says how many
instances it uses, and `JUDGE_SOCKET_DIR` (default `/run/judge-runner`) where systemd makes their directories, so instance
`n` is `<dir>/<n>/sock`. With no runner running a Submit is not lost: the API tries each submission twice, and then the
reader sees Judge Error ("please submit again"). Enable as many instances as `JUDGE_WORKERS` says.

One-time set-up on the server (the deploy workflow does not do this yet):

```
groupadd --system judge-socket
useradd --system --no-create-home --shell /usr/sbin/nologin --gid judge-socket judge-runner
usermod -aG judge-socket <the API's user>
cp /opt/prototype-katta/ops/judge-runner@.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now judge-runner@1
```

Check the unit with `systemd-analyze security judge-runner@1` (the exposure should read SAFE; the one mark against it,
`UMask=`, is the group-writable socket the API needs). `backend/test/judgeRunner.test.js` checks that every directive of
6.1 is still in the file. Python's allowed modules run inside Pyodide, which `npm ci --omit=dev` installs into
`backend/node_modules/pyodide` (pinned to an exact version; the runner loads it from there and never from the network).
