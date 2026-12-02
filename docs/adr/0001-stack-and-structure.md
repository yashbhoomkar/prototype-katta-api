# 0001: Stack and folder structure

Date: 2026-12-02. Status: accepted (owners: Yash Bhoomkar, Aashlesh Wawge).

## Decisions

- **Language and framework:** TypeScript on Node 22 with Express 5.
- **Folder structure:** the Net Ninja MERN layout, grouped by layer:
  `server.ts` → `routes/` → `controllers/` → `models/`, with shared `middleware/`.
  - `app.ts` is split out from `server.ts` so tests can build the app without listening on a port.
  - `config/`, `db/` and `utils/` hold settings checks, the database pool and shared helpers.
- **Database:** PostgreSQL on Supabase, region `ap-south-1` (Mumbai), the same city as the API server.
  - Used only as plain Postgres, through Drizzle ORM.
  - Migrations are generated into `migrations/` and applied by CI and the deploy. The Supabase SDK and Supabase Auth are not used.
  - `models/` hold Drizzle tables and their query functions, in place of Mongoose models.
- **Validation:** Zod for environment settings (checked at startup) and for request bodies.
- **Hosting until launch:** the existing VPS in Mumbai (nginx → `127.0.0.1:5100`).
- **Layer rules:**
  - routes map URLs to controllers;
  - controllers read the request, validate it and respond;
  - models own the SQL;
  - controllers and routes may not import the database driver (enforced by ESLint).
  - Errors are thrown as `AppError` and turned into HTTP responses only in `middleware/errorHandler.ts`.

## Why

- The owners know the Net Ninja structure.
- Express has the largest ecosystem.
- TypeScript catches mistakes before runtime, and the Drizzle tables give typed queries.
- A Postgres database in the same city as the server keeps every query fast.
