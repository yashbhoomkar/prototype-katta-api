# tech-katta-api

The backend for Tech Katta, the software engineering library you can practise in.
TypeScript, Express 5, PostgreSQL (Supabase, Mumbai) through Drizzle. See `docs/adr/0001-stack-and-structure.md`.

## Folder structure (Net Ninja layout)

```
src/
├─ server.ts        start: load settings, connect the database, listen, shut down cleanly
├─ app.ts           build the Express app: middleware, routes, error handling (used by server.ts and tests)
├─ routes/          URL → controller, one file per resource (health.ts, contentRoutes.ts, later user.ts…)
├─ controllers/     read and validate the request, call models, send the response
├─ models/          Drizzle tables and their queries, one file per resource (lessonModel.ts…)
├─ middleware/      requestLogger, errorHandler, notFound (auth.ts: loadSession, requireAuth, CSRF origin check; later rateLimit)
├─ config/env.ts    every setting, checked at startup (the only reader of process.env)
├─ content/         pure lesson layer: block types (blocks.ts) and Markdown → blocks (markdown.ts)
├─ db/              the Postgres pool and the migration runner
└─ utils/           logger, AppError
tests/              Vitest + Supertest; *.integration.test.ts need a real Postgres (CI starts one)
migrations/         generated SQL, committed and reviewed
```

A request goes **route → controller → model**. Controllers never write SQL (ESLint enforces it).

## Run locally

```
npm ci
cp .env.example .env      # point DATABASE_URL at a local Postgres
npm run db:migrate
npm run dev               # http://localhost:5100/health and /ready
```

Checks before a PR: `npm run lint && npm run typecheck && npm test && npm run build`
(`npm run format` fixes formatting).

## Endpoints so far

The full frontend contract (params, example responses, errors, cache and CORS, cookies) is in [docs/api.md](docs/api.md).

| Route                                     | Meaning                                                                                                                                                                                                                                                                |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`                             | The process is up. Returns the version; never touches the database                                                                                                                                                                                                     |
| `GET /ready`                              | The database answers. 200, or 503 when it does not                                                                                                                                                                                                                     |
| `GET /v1/lessons/latest?limit=`           | The newest published lessons across courses (limit 1-50, default 10), each with its course                                                                                                                                                                             |
| `GET /v1/courses`                         | Every course in display order, with its published lesson count                                                                                                                                                                                                         |
| `GET /v1/courses/:course`                 | The course with its modules and published lessons in order                                                                                                                                                                                                             |
| `GET /v1/search?q=`                       | Up to 20 published lessons matching `q` (2-100 characters; web-style: `"phrase"`, `-word`, `or`), best first: `courseSlug`, `lessonSlug`, `title`, `snippet`. Cached 60 s                                                                                              |
| `GET /v1/sitemap`                         | `{ courses: [{ slug, updatedAt, lessons: [{ slug, updatedAt }] }] }`, published lessons only, from one query. Cached 5 min, 1 h at Cloudflare                                                                                                                          |
| `POST /v1/feedback`                       | Reader feedback on a lesson, no sign-in: `courseSlug`, `lessonSlug`, `kind` (`mistake`, `unclear`, `helpful`), optional `message` (up to 1,000 characters) and `headingId`. 202 with no body; never cached; 10 a minute per IP; a hidden `website` field is a honeypot |
| `GET /v1/courses/:course/lessons/:lesson` | One published lesson: `body` (Markdown) and `blocks` (the same text compiled for rendering; empty until imported, then the website uses `body`), both empty/`null` with `locked: true` when the lesson is not free, headings, module, previous and next                |

Read API rules: slugs are checked against the same pattern as the database (a bad slug is a 400; an unknown course, or a lesson that is unknown, a draft or scheduled, is a 404). Responses list their fields explicitly and carry no internal ids. Successful responses have an `ETag` and `Cache-Control: public, max-age=60, s-maxage=300`; a matching `If-None-Match` gets a 304. Errors are not cached.

Search uses a generated `tsvector` column on `lessons` (title weight A, summary B, body C) with a GIN index and `websearch_to_tsquery`. Results are ranked in a subquery and `ts_headline` runs only on the final rows. A snippet is lesson text with the matches in `<mark>`; everything else in it is HTML-escaped, so it is safe to render as HTML.

Feedback is stored in `lesson_feedback` (row level security on, no policies). No IP address is stored: `ip_hash` is an HMAC of the UTC day and the IP, keyed with `FEEDBACK_SALT`, so it can only spot repeats within a day (one "helpful" vote per sender per lesson per day). Without `FEEDBACK_SALT` the endpoint answers 503. Read it with `npm run feedback:report [days]` (`npm run feedback:report:prod [days]` on the VPS, after a build). The 10-a-minute limit is in memory and per process; #28 will generalise it. Both the limit and the hash use `req.ip` (`trust proxy` is 1, for nginx). If Cloudflare is also in front, nginx must pass the visitor's real address (its real-ip module with Cloudflare's ranges), or every visitor behind one edge shares one limit and one hash.

## Content tables

Structured like fanout.sh: **course → numbered modules → lessons**. Lesson URLs are flat (`/courses/<course>/lessons/<lesson>`). The database is the source of truth for lesson text.

| Table              | Holds                                                                                                                                                                                                              |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `courses`          | slug, title, summary, `open` / `coming_soon`, display position                                                                                                                                                     |
| `modules`          | belongs to a course; numbered position ("01 Foundations"); not part of any URL                                                                                                                                     |
| `lessons`          | belongs to a module **of the same course** (enforced by a foreign key); slug unique per course; `body_md`, `body_blocks`, `headings`, reading minutes, `is_free`; `published_at` empty = draft, future = scheduled |
| `lesson_revisions` | every saved version of a lesson, so an edit can be undone                                                                                                                                                          |
| `lesson_feedback`  | what readers report about a lesson; a daily salted hash of the sender, never an IP                                                                                                                                 |

All five tables have row level security on and no policies. Supabase's public API roles therefore can't read or write them; the API connects as the table owner, which RLS doesn't restrict.

Lessons are written in Markdown and compiled to `body_blocks` when they are imported, never per request: see [docs/lesson-format.md](docs/lesson-format.md).

For a local database: `npm run db:migrate`, then `npm run db:seed` to add a sample course. The seed refuses to run when `NODE_ENV` is production.

## Sign in

Readers sign in with **Google** (OAuth). There are no passwords and no Supabase Auth: sessions live in our Postgres.

| Route                                              | Meaning                                                                                                             |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/auth/google/start?returnTo=`              | Redirects to Google. `returnTo` must be on a `CORS_ORIGINS` origin, else it goes to the first one                   |
| `GET /v1/auth/google/callback`                     | Checks state and PKCE, upserts the user, sets the `tk_session` cookie, redirects back (`?auth_error=` on a failure) |
| `POST /v1/auth/logout`                             | Deletes the session and clears the cookie                                                                           |
| `GET /v1/me`                                       | `{ user }`, or 401. Never cached                                                                                    |
| `GET /v1/me/progress?course=<slug>`                | The reader's progress in one course                                                                                 |
| `PUT /v1/me/progress/:course/:lesson` `{ status }` | `started` or `completed`; published lessons only                                                                    |
| `DELETE /v1/me`                                    | Deletes the account; sessions, linked accounts and progress go with it (one transaction). 204, never cached         |

- **Tables** (RLS on, no policies): `users`, `oauth_accounts`, `sessions`, `lesson_progress`. `oauth_accounts` keeps a provider column (text), so another provider can be added without a migration. Only an email Google reports as verified is stored or used to link.
- **Sessions:** the cookie holds a random token; only its SHA-256 is stored. 30 days, lengthened at most once a day. Expired rows are deleted in batches on login. Cookie: `tk_session`, httpOnly, Secure, SameSite=Lax, host-only.
- **Progress** is set to exactly the status sent (so a client can reopen a completed lesson); the website decides when to send `started`.
- **Only `/v1/me` reads the session**, so public content routes stay cacheable and never touch it.
- **CSRF:** a POST, PUT or DELETE under `/v1` must carry an `Origin` that is in `CORS_ORIGINS`. Only the sign-in routes (`/v1/auth`, `/v1/me`) use credentialed CORS for those origins; public routes answer `*`.
- **Settings** (see `.env.example`): `GOOGLE_CLIENT_ID/SECRET`, `AUTH_COOKIE_SECRET`, `API_PUBLIC_URL`, `CORS_ORIGINS`. Sign-in is optional: while any of them is missing the sign-in routes answer 503 and the app still starts. For local sign-in over `http://localhost` use Chrome or Firefox: they accept Secure cookies on localhost, Safari does not. Callback URL to register: `<API_PUBLIC_URL>/v1/auth/google/callback`.

## How we work

Tasks are tracked in GitHub Issues on this repo. See [docs/WORKFLOW.md](docs/WORKFLOW.md) for the milestones, the labels, and the one issue → one PR flow.

- **Branches:** keep them to a minimum. Each session works on one branch and keeps one PR open at a time; the PR says `Closes #<issue>`.
  - CI must be green: format, lint, typecheck, tests (with a real Postgres), migrations and build.
  - Squash merge.
  - The Free plan can't enforce branch protection on a private repo, so this is a team rule.
  - Run `/code-review` on the PR and handle its findings; once CI is green, the session merges it itself.
- **Secrets:** repository secrets, never in git. On the Free plan, organization secrets don't reach private repos.
  - `DATABASE_URL`: the Supabase Session pooler string.
  - The VPS settings (`VPS_HOST`, `VPS_USER`, `VPS_FINGERPRINT`, `VPS_SSH_KEY`) and the API's own settings (`CORS_ORIGINS`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `AUTH_COOKIE_SECRET`, `FEEDBACK_SALT`, `API_PUBLIC_URL`) are listed in [docs/deploy.md](docs/deploy.md).
- **Schema changes:**
  - edit a model;
  - run `npm run db:generate`;
  - commit the migration;
  - once it is on `main`, the **Migrate database** workflow backs up the database, then applies it to Supabase. Already-applied migrations are skipped. It runs on pushes to `main` that change `migrations/`, and can be run by hand from Actions; run it by hand if it didn't start.
- **Import content:** lessons live in Postgres only. Write them as a Markdown course folder, then `npm run content:import -- <dir> --emit-sql lessons.sql` produces one SQL script to run in the Supabase SQL editor. See [docs/content-import.md](docs/content-import.md).
- **Check database:** a manual workflow that confirms `DATABASE_URL` reaches CI and Supabase answers. It never prints the value.
- **Backups:** every night a workflow dumps the database, proves the dump restores, and keeps it for 7 days. This also keeps the Free-plan project awake. See [docs/backup-and-restore.md](docs/backup-and-restore.md).
- **Deploy:** the **Deploy** workflow builds `main`, ships it to the VPS, restarts the `tk-api` service and checks `/ready`, going back to the previous release if it fails. It runs on every push to `main` (except Markdown or `docs/`-only changes) and by hand from Actions. It does not run migrations, but waits for the **Migrate database** run when a push changes them. One-time setup (secrets, `scripts/vps-bootstrap.sh`, TLS) is in [docs/deploy.md](docs/deploy.md).
