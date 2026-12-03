# Deploying the API to the VPS

The **Deploy** workflow takes `main` to the server: it builds on the runner, uploads one tarball, switches the `current` symlink, restarts the `tk-api` systemd unit and waits for `/ready`. If the new release does not come up within 60 seconds it switches back to the previous one and fails.

It runs on every push to `main` (so every merged PR ships), except a push that only changes Markdown or `docs/`. You can also start it by hand: Actions → Deploy → Run workflow, on `main`.

It does **not** run database migrations. The **Migrate database** workflow does that when migrations reach `main`. When a push changes `migrations/`, Deploy waits for that Migrate database run on the same commit and stops if it fails, so new code never starts against the old schema. A manual run also waits for a Migrate database run on its commit, if there is one.

The old API (`tech-katta-api` unit, `tech-api.katta.cc`) is never touched.

## Owner checklist

Do these in order.

### 1. Add the secrets

Settings → Secrets and variables → Actions. `VPS_HOST`, `VPS_USER` (defaults to `deploy`), `VPS_FINGERPRINT` and `VPS_SSH_KEY` already exist for **Check VPS**. Add the API's own settings as **repository secrets**:

| Secret                 | Required | Meaning                              |
| ---------------------- | -------- | ------------------------------------ |
| `DATABASE_URL`         | yes      | Supabase Session pooler string       |
| `CORS_ORIGINS`         | no       | Website origins, comma-separated     |
| `GOOGLE_CLIENT_ID`     | no       | Google sign-in                       |
| `GOOGLE_CLIENT_SECRET` | no       | Google sign-in                       |
| `AUTH_COOKIE_SECRET`   | no       | Signs the session cookie             |
| `FEEDBACK_SALT`        | no       | Salt for hashing feedback submitters |
| `API_PUBLIC_URL`       | no       | `https://api-v2.katta.cc`            |

Missing optional secrets are skipped. The API does not read the Google, cookie, feedback or public-URL settings yet; they are written to the server's environment file so the code that needs them only has to read them. Leave them out until that code is merged if you prefer not to keep copies on the server. The workflow also sets `NODE_ENV=production`, `PORT=5100` and `APP_VERSION=<commit sha>`. Run **Check VPS** once to confirm the server settings work.

### 2. Run the bootstrap script on the server

Read `scripts/vps-bootstrap.sh` and the three files in `deploy/` first. Then copy both folders to the server and run, as root:

```
sudo bash scripts/vps-bootstrap.sh
```

It creates `/opt/tk-api`, installs the systemd unit, the sudo rule (the `deploy` user may only run `systemctl restart tk-api`, `systemctl --no-pager status tk-api` and `systemctl is-active tk-api`) and the nginx site, and enables (does not start) `tk-api`. It needs Node 22 at `/usr/bin/node`. It is safe to run again.

### 3. TLS

Cloudflare is in front, so pick one:

- **Cloudflare origin certificate:** save the certificate and key as `/etc/tech-katta/tls/origin.pem` and `origin.key` (the nginx site expects these paths; if the old API's certificate already covers `api-v2.katta.cc`, there is nothing to do), or
- **certbot:** get a certificate for `api-v2.katta.cc` and change the two `ssl_certificate` lines in `/etc/nginx/sites-available/api-v2.katta.cc` (and in `deploy/nginx-api-v2.conf`).

Until a certificate is in place the script leaves the site disabled and says so; run it again afterwards. Also point `api-v2.katta.cc` at the server in Cloudflare DNS (proxied).

### 4. Run Deploy by hand

Actions → Deploy → Run workflow → branch `main`. Watch the last step: it ends with "release … is live: /ready answered", or rolls back and fails.

### 5. Check it from outside

Open `https://api-v2.katta.cc/ready`. It returns 200 when the database answers.

### 6. Deploy on every push to main

This is on (since the first deploy worked on 2026-12-03). Two things to know:

- **Old code runs against the new schema for a moment.** Migrations are applied before the new release starts, while the previous release is still serving. Keep schema changes backward compatible: add a column or table first, and remove the old one in a later release.
- **Merging twice in a row ships only the newer commit.** The deploy for the older one notices that `main` has moved on, and skips with a notice instead of failing. Commits that only touch Markdown or `docs/` start no deploy, so they never make an older code commit skip. If such a commit cancels the code commit's CI, that deploy fails and says so; run Deploy by hand once CI passes on `main`.

## After launch: lock the origin to Cloudflare

The nginx site passes `CF-Connecting-IP` through as received, and the API does not read it yet. Before any code trusts it (rate limiting, the feedback hash), make the server accept web traffic only from Cloudflare's address ranges (a firewall rule) or turn on Authenticated Origin Pulls. Otherwise anyone who finds the server's address can forge it.

## How a deploy works

0. A gate job checks that this is the tip of `main` and that the CI checks (**Lint, typecheck, test, build** and **Deploy scripts and workflows**) passed on that commit, plus **Migrate database** when the push changed migrations. It waits up to 20 minutes for them. If `main` moves on while it waits, a push run skips (the newer run deploys); a manual run fails.
1. Build on the runner: `npm ci`, `npm run build`, then `npm ci --omit=dev` into a clean folder. One tarball holds `dist`, `node_modules` (production only), `package.json`, `migrations` (for reference) and a `RELEASE` file with the commit SHA.
2. SSH uses the deploy key and the pinned host key: the server's key must match `VPS_FINGERPRINT`, and host key checking stays on.
3. The tarball is unpacked into `/opt/tk-api/releases/<sha>/`.
4. The environment file is built from the secrets and staged on the server (mode 600). The values travel on SSH's stdin, never on a command line. It becomes `/opt/tk-api/shared/.env` in the next step, together with the new release, so the running service never sees new settings with old code.
5. `current` is switched to the new release, `tk-api` is restarted, and `http://127.0.0.1:5100/ready` is polled for up to 60 seconds.
6. If it does not answer, the previous release and its `.env` are put back, and the failed release is deleted, the unit is restarted, and the job fails. (A failing _first_ deploy has nothing to go back to.)
   Re-running Deploy on the commit that is already live is a restart with the new environment; if that fails, the previous environment is put back.
7. The newest 5 releases are kept; older ones are deleted. The live release and the one before it are never deleted.

Only one deploy runs at a time; a second one waits.

## Rolling back by hand

Deploy always takes the tip of `main`, so to go back to an older release, run this on the server as the deploy user:

```
ls /opt/tk-api/releases        # only the newest 5 are kept; pick one that is still there
/opt/tk-api/shared/release.sh rollback <older-sha>
```

It switches `current`, restarts `tk-api`, waits for `/ready` and records that release as the one later deploys fall back to. This changes only the code. `/opt/tk-api/shared/.env` stays as the last deploy wrote it, so if that deploy renamed or changed a setting, fix the file by hand too.

## Tests

`scripts/test-deploy.sh` runs the server-side release script against a temporary folder with a fake `systemctl` and `curl`, covering switching, rollback and pruning. CI runs it, plus shellcheck and actionlint.
