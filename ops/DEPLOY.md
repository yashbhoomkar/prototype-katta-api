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
`ACCOUNTS_DB` (default `techkatta_v2`; the live prototype's users stay in techkatta_proto; they are copied over in a later migration), `NODE_ENV=production`, `PORT=5200`, `CONTENT_DIR`, `PROBLEMS_DIR` and `SITE_FILE` (`.../current/articles`, `.../current/problems`, `.../current/site.json`, so a rollback restores all content) and
`RELEASE_NAME` (shown by `/health`). The old `AI_*` and `JUDGE_*` settings are gone; nothing reads them.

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

## Before the first deploy

- Create a GitHub environment named `production` (Settings, Environments) with "Deployment branches: main only", and
  move the secrets `VPS_SSH_KEY` and `MONGODB_URI` (and `SESSION_SECRET` if used) into it. The deploy job runs in that
  environment and only on `main`, so no other branch can read them.
- Secrets: `VPS_SSH_KEY`, `MONGODB_URI`; optional `SESSION_SECRET`.
- Variables (all optional): `VPS_HOST`, `VPS_USER`, `VPS_FINGERPRINT`, `GOOGLE_CLIENT_ID`, `FRONTEND_ORIGIN`,
  `ACCOUNTS_DB`, `SIGNIN_REQUIRED`. Delete leftover `AI_*` and `JUDGE_WORKERS` variables; they are ignored.
- If a variable `SIGNIN_REQUIRED` is already set to 1, the API will require sign-in; set it to 0 for open articles.
