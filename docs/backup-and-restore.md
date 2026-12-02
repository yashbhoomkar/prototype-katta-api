# Backup and restore

Lessons live only in the database, so these backups are the only other copy of the content.

## What runs

**The "Back up database" workflow** (`.github/workflows/backup-database.yml`) runs every night at 02:17 in India. You can also run it by hand from Actions. It:

1. dumps the `public` schema (our tables) and the `drizzle` schema (the record of applied migrations) from Supabase. Supabase's own schemas, such as `auth` and `storage`, are left out because we don't use them;
2. restores the dump into an empty Postgres 17 inside the job, and fails if any table is missing, so a backup that can't be restored is caught the same night;
3. keeps the dump (`tech-katta-YYYY-MM-DD.dump`, Postgres custom format) as a workflow artifact for **7 days**.

The dump's queries count as database activity, which is what Supabase looks at before pausing a Free-plan project after a week. Supabase staff have said queries count, not just open connections, but the threshold isn't published. Check the dashboard in the first weeks; if it still warns about pausing, add a small daily write.

**If a scheduled night fails,** the workflow opens an issue titled "Nightly database backup failed" (or comments on the open one). Close it once a run succeeds.

**Who can download the dumps:** anyone with read access to this repo. Today that is the owners only.

## Restore

1. **Download a dump:** Actions → "Back up database" → a successful run → Artifacts.
2. **Restore it into a fresh, empty database** (a new Supabase project or a local Postgres). The client must be Postgres 17 or newer.
   ```
   pg_restore --dbname="<target connection string>" --clean --if-exists --no-owner --no-privileges --exit-on-error tech-katta-YYYY-MM-DD.dump
   ```
   - This **replaces the whole `public` schema**, not just the tables in the dump: `--clean` drops `public` and creates it again.
   - To recover production, restore into a fresh database, check it, and then point `DATABASE_URL` at it. Don't restore over the live database.
   - Paste the connection string in your own terminal only. Never put it in an issue, a PR or chat.
3. **Check it:** run `npm run db:migrate` against the target. It should report `migrations: up to date`.

## Test it yourself

`scripts/backup-database.sh <file>` does the same as the workflow against any two databases. Set `SOURCE_DATABASE_URL` (what to back up) and `RESTORE_DATABASE_URL` (an empty scratch database) in the environment.
