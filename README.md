# Tech Katta API: the prototype copy

**This repo is for experimenting.** It is a copy of `Tech-Katta-Org/tech-katta-api` at `21216b1` (2026-12-05, with
its history), deployed on every push to `main` to **https://prototype-api.katta.cc**, on the same server as production
but apart from it (own folder, service, port, Nginx site and database: `ops/PROTOTYPE.md`). Its website is
`Tech-Katta-Org/prototype-katta-web` at `prototype.katta.cc`. Production stays `tech-katta-api` → tech-api.katta.cc.

The API of Tech Katta's system design lab: articles, canvas problems, Practice, drills and guides. It also judges
submissions on the server, signs readers in with Google and stores their progress.

This code came from `yashbhoomkar/tech-katta` at `e24b8f3` (2026-12-01), with its history (owner decision of
2026-12-05; `Tech-Katta-Org/context` `06-PLAN.md`, phase 2). The earlier library API (TypeScript, Postgres on
Supabase) that lived here ends at commit `e6edd5a`.

## What is where

| Path | What |
|---|---|
| `backend/` | The API: Node 22, one runtime dependency (`mongodb`). Entry `src/server.js`; settings in `.env.example`; container `Dockerfile` |
| `packages/engine/` | The judge and the canvas model. **The website uses it too**: `Tech-Katta-Org/tech-katta-web` checks out this repo when it builds and tests |
| `content/` | Every article, problem, drill and guide, as JSON. Served only by this API, and read by the website's build. Format: `content/README.md` |
| `tools/eval/` | `calibrate.mjs`: every canvas problem's reference passes and each wrong design fails its named test |
| `tools/tts/` | Narration chunks from the articles |
| `ops/` | Setting up and auditing the API's server |
| `HOSTING.md` | Where each part runs and how to move it (written when the site and API were one repo) |
| `scripts/backup-database.sh`, `docs/backup-and-restore.md` | The nightly backup of the parked Supabase database (the earlier library's lessons) |

## Shared with the website

`packages/engine/`, `content/` and `backend/src/services/content/public.js` are used by `tech-katta-web` too.
They live here, and the website pins the commit of this repo it was built against (`.api-ref` in that repo). After
changing any of them here, update the website's `.api-ref` in a PR there, so the browser and the server judge with
the same code.

## Run locally

```bash
cd backend && npm ci
SIGNIN_REQUIRED=0 NODE_ENV=production PORT=8787 FRONTEND_ORIGIN=http://localhost:4173 node src/server.js
```

It serves `../content`. Sign-in needs `GOOGLE_CLIENT_ID`, `MONGODB_URI` and `SESSION_SECRET`; without them it runs
with sign-in off.

## Test

```bash
cd backend && npm test                           # API, content, sign-in (downloads a MongoDB binary), Practice judge
node backend/scripts/check-content.mjs content   # validate the content folder
node tools/eval/calibrate.mjs                    # every canvas problem is calibrated
```

## Deploy

**Deploys are manual for now.** The **Deploy Tech Katta Backend** workflow runs only by hand while the code moves
here. It turns back on at step 5 of the move, once the server's checkout at `/opt/tech-katta` fetches from this
repo.

The workflow tests, then deploys exactly that commit to the VPS (systemd unit `tech-katta-api`, port 5000). It copies
`content/` into a dated release, and rolls back if `/health` does not report the new release. Secrets and variables
(names only): `VPS_SSH_KEY`, `VPS_HOST`, `VPS_USER`, `VPS_FINGERPRINT`, `MONGODB_URI`, `GOOGLE_CLIENT_ID`,
`SESSION_SECRET`, `ORIGIN_CERT`, `ORIGIN_KEY`, and the variable `SIGNIN_REQUIRED`. Optional ones are listed in the
workflow.
