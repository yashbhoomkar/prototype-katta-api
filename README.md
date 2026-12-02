# tech-katta-api

The backend for Tech Katta, the software engineering library you can practise in.
TypeScript, Express 5, PostgreSQL (Supabase, Mumbai) through Drizzle. See `docs/adr/0001-stack-and-structure.md`.

## Folder structure (Net Ninja layout)

```
src/
├─ server.ts        start: load settings, connect the database, listen, shut down cleanly
├─ app.ts           build the Express app: middleware, routes, error handling (used by server.ts and tests)
├─ routes/          URL → controller, one file per resource (health.ts, later lessons.ts, user.ts…)
├─ controllers/     read and validate the request, call models, send the response
├─ models/          Drizzle tables and their queries, one file per resource (lessonModel.ts…)
├─ middleware/      requestLogger, errorHandler, notFound (later requireAuth, rateLimit)
├─ config/env.ts    every setting, checked at startup (the only reader of process.env)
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

| Route         | Meaning                                                            |
| ------------- | ------------------------------------------------------------------ |
| `GET /health` | The process is up. Returns the version; never touches the database |
| `GET /ready`  | The database answers. 200, or 503 when it does not                 |

API routes will live under `/v1`.

## How we work

Tasks are tracked in GitHub Issues on this repo. See [docs/WORKFLOW.md](docs/WORKFLOW.md) for the milestones, the labels, and the one issue → one branch → one PR flow.

- **Branches:** name them `<issue>-short-name` (e.g. `11-content-tables`), then open a PR into `main` that says `Closes #<issue>`.
  - CI must be green: format, lint, typecheck, tests (with a real Postgres), migrations and build.
  - Squash merge.
  - The Free plan can't enforce branch protection on a private repo, so this is a team rule. CODEOWNERS requests a review from both owners.
- **Secrets:** repository secrets, never in git. On the Free plan, organization secrets don't reach private repos.
  - `DATABASE_URL`: the Supabase Session pooler string.
  - Later: the VPS deploy settings.
- **Schema changes:**
  - edit a model;
  - run `npm run db:generate`;
  - commit the migration;
  - the deploy applies it.
- **Check database:** a manual workflow that confirms `DATABASE_URL` reaches CI and Supabase answers. It never prints the value.
- **Backups:** every night a workflow dumps the database, proves the dump restores, and keeps it for 7 days. This also keeps the Free-plan project awake. See [docs/backup-and-restore.md](docs/backup-and-restore.md).
