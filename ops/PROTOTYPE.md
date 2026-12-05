# The prototype API (prototype-api.katta.cc)

This repo is the experimenting copy of `Tech-Katta-Org/tech-katta-api` (copied at `21216b1` on 2026-12-05, with its
history). It runs on the same VPS as the production API, fully apart from it; `.github/workflows/deploy.yml` lists
every path, port and name of both. The website that uses it is `Tech-Katta-Org/prototype-katta-web` at
`prototype.katta.cc`.

## What it needs

| Where | Name | Needed for |
|---|---|---|
| Secret | `VPS_SSH_KEY` | **Required.** The deploy key (the private key the production deploy uses) |
| Secret | `MONGODB_URI` | Sign-in and saved progress. Without it the API runs signed out. Accounts go to the database `techkatta_proto`, never `techkatta_app` |
| Secret | `SESSION_SECRET` | Optional: without it the server makes one once and keeps it in `/etc/prototype-katta/session.secret` |
| Secret | `AI_API_KEY`, `ADMIN_EMAILS` | Optional, as in production |
| Variable | `VPS_HOST`, `VPS_USER`, `VPS_FINGERPRINT` | Optional: default to the current server |
| Variable | `GOOGLE_CLIENT_ID`, `ACCOUNTS_DB`, `AI_*`, `JUDGE_WORKERS` | Optional |
| Variable | `SIGNIN_REQUIRED` | Optional. The prototype requires sign-in by default (owner, 2026-12-05); set it to `0` to open every text to everyone, as tech.katta.cc does |

Google sign-in also needs `https://prototype.katta.cc` in the Google client's **Authorized JavaScript origins**
(Google Cloud console → APIs & Services → Credentials → the web client).

## The certificate (once, and again only if the server is rebuilt)

Cloudflare checks the origin's certificate (Full (strict)). The private key is made on the server by the first
deploy and never leaves it. That deploy prints a certificate request (`-----BEGIN CERTIFICATE REQUEST-----`, public).
A Cloudflare Origin certificate for `prototype-api.katta.cc` is made from it (Cloudflare → katta.cc → SSL/TLS → Origin
Server → Create Certificate → "Use my private key and CSR", or the API `POST /certificates`) and committed as
`ops/prototype-api-origin.pem` (a certificate is public). The next deploy installs it. Only then does the DNS record
`prototype-api` (proxied, the server's address) go in; before that Cloudflare would answer 526.

## Taking it away

On the server: `systemctl disable --now prototype-katta-api`, remove `/etc/systemd/system/prototype-katta-api.service*`,
`/etc/nginx/sites-enabled/prototype-api`, `/etc/nginx/sites-available/prototype-api`, `/opt/prototype-katta`,
`/var/lib/prototype-katta`, `/etc/prototype-katta`, then `nginx -t && systemctl reload nginx`. Delete the DNS record
`prototype-api`.
