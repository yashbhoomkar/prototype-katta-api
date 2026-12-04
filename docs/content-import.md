# Importing lessons

Postgres is the only store the API serves lessons from. The lessons are written as Markdown in [`content/`](../content/README.md) on `main`, reviewed in pull requests, and the importer turns a folder into rows (course → modules → lessons), either directly or as a SQL script you run yourself.

## The folder

```
<course>/course.yaml                  slug, title, summary, status (open | coming_soon), position
<course>/01-foundations/module.yaml   title, summary (optional)
<course>/01-foundations/01-what-it-is.md
<course>/01-foundations/02-latency.md
<course>/02-storage/module.yaml
...
```

- **Positions come from the numbers.** `01-foundations` is module 1, `02-latency.md` is lesson 2 of its module. Numbers run 1, 2, 3 with no gaps and no repeats.
- **Slugs.** A module's slug is its folder name after the number. A lesson's slug is its file name after the number, unless the front matter sets `slug`. Slugs are lowercase letters and digits with single hyphens (`SLUG_PATTERN`). Slugs are at most 100 characters. Lesson slugs are unique across the whole course, because lesson URLs are flat.
- **A folder of courses** works too: point the importer at a folder with no `course.yaml` and it imports every subfolder that has one.
- Dot-folders are ignored. Any other folder in a course must be a numbered module; any `.md` in a module must be a numbered lesson. Other files (images, notes) are ignored.

`course.yaml` and `module.yaml` reject keys they don't know, so a typo is an error.

### Lesson front matter

```
---
slug: latency-basics     # optional; defaults to the file name
title: Latency           # required
summary: How long one request takes.   # optional
is_free: true            # required: true or false
published_at: 2026-01-06T09:00:00Z     # empty or missing = no date set (a new lesson is a draft)
---

The Markdown body…
```

`published_at` is a date (`2026-01-06`, midnight UTC) or a date-time with a time zone. Empty or missing sets no date: a new lesson is a draft, and an existing lesson keeps whatever date the database has (so publishing or unpublishing by hand survives a re-import). A future date is scheduled. Drafts and scheduled lessons are not served until their time comes.

The body is compiled to `body_blocks`, `headings` and `reading_minutes` by `compileLesson` (see [lesson-format.md](lesson-format.md)). A body it cannot compile is reported with the file and line.

## Running it

```
npm run content:import -- <dir> --emit-sql lessons.sql   # write one SQL script, touch no database
npm run content:import -- <dir> --dry-run                # print what would change, write nothing
npm run content:import -- <dir>                          # import straight into DATABASE_URL
```

`--publish-at <ISO>` (a date, or a date-time with a time zone) sets `published_at` on lessons whose front matter leaves it empty (new lessons without it stay drafts). It overwrites the stored date of those lessons, so use a fixed value and pass it only when you mean it.

The importer reads and checks the **whole** folder first. If anything is wrong it prints every problem with its file (and line, when known) and writes nothing. A direct import then writes each course in one transaction: all of a course, or none of it. In a folder of courses each course commits separately, so a failure in one leaves the earlier ones written.

## The SQL script

`--emit-sql <file>` validates and compiles exactly like a normal run, then writes the script instead of connecting to a database (no `DATABASE_URL` needed). Paste it into the Supabase SQL editor, or send it through an MCP `execute_sql` call.

- Plain SQL, no psql meta-commands, one `BEGIN … COMMIT` for everything. If a statement fails, nothing is committed.
- If a statement fails, the session is left in an aborted transaction until it ends: run `ROLLBACK;` (or open a new SQL editor tab) before pasting the fixed script, or the advisory lock stays held.
- Safe to run again: `INSERT … ON CONFLICT DO UPDATE … WHERE <row> IS DISTINCT FROM <new row>`, so an unchanged row is not touched. A revision is written only when a lesson is new or its title or body differs, decided inside the SQL.
- No hard-coded ids: courses are found by slug and modules by position.
- Text is dollar-quoted with a random tag that is checked not to occur in the text.
- Same rules as a direct import (table below), except it prints no report. Its last statement lists the lessons that are in the database but not in the folder (kept, never deleted), so a renamed lesson file that left its old row behind shows up.
- **It overwrites.** Like a direct import, running it makes the database match the folder for every field it sets, except `published_at` when the front matter leaves it empty. Edit the folder instead of editing those fields in the database.
- A folder module whose slug is still held by a module that is only in the database (kept as missing) makes the script, or a direct import, fail on the unique slug constraint and roll back (`--dry-run` cannot see it). Rename or delete the old module in the database first.

**From GitHub, with no SQL to paste:** merge the folder to `main` (or push it to a branch), then run Actions → **Import content** → Run workflow, on `main`. Give it the branch (`ref`, usually `main`), the folder inside it (`path`, e.g. `content/foundations`) and a `mode`. `dry-run` prints what would change and writes nothing. `import` takes a fresh database backup first, then imports with `--yes`. `publish_at` is passed on as `--publish-at`. Two imports never run at once.

A direct import prints, per course, how many modules and lessons were created, updated and unchanged, how many revisions were written, and which rows are **missing**.

| Rule          | Behaviour                                                                                                                                                                                                                                                                  |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Matching      | Courses and lessons by slug (a lesson can move between modules and keep its row). Modules by position within the course: renaming the folder `01-basics` to `01-intro` renames module 1.                                                                                   |
| Unchanged     | A second import of the same folder writes nothing, not even `updated_at`.                                                                                                                                                                                                  |
| Revisions     | A `lesson_revisions` row (`saved_by` = `import`) when a lesson is new or its title or body changed. Changing the summary, `is_free` or `published_at` alone writes none.                                                                                                   |
| Never deletes | A lesson or module in the database but not in the folder is listed as missing and left alone. If a missing lesson sits where a folder lesson belongs, it is moved to the end of its module so the folder can take the place. Delete lessons in the database, deliberately. |
| Dry run       | Compares rows in memory only, so it cannot catch a database constraint failure (for example a module slug still held by a database-only module).                                                                                                                           |
| Production    | Refuses to run when `NODE_ENV` is `production` (the default when unset) or `DATABASE_URL` is not on this machine, unless `--yes` is given. This applies to `--dry-run` too.                                                                                                |
