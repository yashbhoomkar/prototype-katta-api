import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { loadEnv } from '../config/env.js';
import { connectDb } from '../db/index.js';
import { importCourse, planCourseImport, type CourseReport } from './importCourse.js';
import { emitSql } from './emitSql.js';
import { readContent, type ContentError, type CourseInput } from './readCourse.js';
import { parseInstant } from './schema.js';

// npm run content:import -- <dir> [--dry-run] [--yes] [--publish-at <ISO>]
// npm run content:import -- <dir> --emit-sql <file> [--publish-at <ISO>]
// <dir> is one course folder or a folder of courses. See docs/content-import.md.

export function formatErrors(errors: ContentError[]): string {
  return errors.map((e) => `  ${e.file}${e.line ? `:${e.line}` : ''}  ${e.message}`).join('\n');
}

export function formatReport(reports: CourseReport[], dryRun: boolean): string {
  const lines: string[] = [dryRun ? 'Dry run: nothing was written.' : 'Imported.'];
  for (const r of reports) {
    const c = (x: CourseReport['lessons']) => `${x.created} created, ${x.updated} updated, ${x.unchanged} unchanged`;
    lines.push(
      '',
      `${r.slug}: course ${r.course}`,
      `  modules: ${c(r.modules)}`,
      `  lessons: ${c(r.lessons)}`,
      `  revisions ${dryRun ? 'to write' : 'written'}: ${r.revisions}`,
    );
    if (r.missingModules.length)
      lines.push(`  missing modules (in the database, not in the folder; kept): ${r.missingModules.join(', ')}`);
    if (r.missingLessons.length)
      lines.push(`  missing lessons (in the database, not in the folder; kept): ${r.missingLessons.join(', ')}`);
  }
  return lines.join('\n');
}

// Production is anything that says so, or any database not named as this machine (a URL with no host
// falls back to PGHOST, so it counts as not local).
export function isProduction(env: { NODE_ENV: string; DATABASE_URL: string }): boolean {
  if (env.NODE_ENV === 'production') return true;
  let host: string;
  try {
    const url = new URL(env.DATABASE_URL);
    // node-postgres also reads ?host= / ?hostaddr=, which can point a host-less URL anywhere.
    if (url.searchParams.has('host') || url.searchParams.has('hostaddr')) return true;
    host = url.hostname;
  } catch {
    return true; // unreadable: do not guess it is safe
  }
  return !['localhost', '127.0.0.1', '[::1]', '::1'].includes(host);
}

const USAGE =
  'Usage: npm run content:import -- <dir> [--dry-run] [--yes] [--publish-at <ISO>]\n' +
  '       npm run content:import -- <dir> --emit-sql <file> [--publish-at <ISO>]';

// Lessons whose front matter leaves published_at empty get `at`; the rest keep theirs.
export function withPublishAt(courses: CourseInput[], at: Date): CourseInput[] {
  return courses.map((c) => ({
    ...c,
    modules: c.modules.map((m) => ({
      ...m,
      lessons: m.lessons.map((l) => (l.publishedAt ? l : { ...l, publishedAt: at })),
    })),
  }));
}

export async function main(argv: string[]): Promise<number> {
  try {
    return await run(argv);
  } catch (e) {
    console.error(`Import failed: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

async function run(argv: string[]): Promise<number> {
  let args;
  try {
    args = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        'dry-run': { type: 'boolean' },
        yes: { type: 'boolean' },
        'emit-sql': { type: 'string' },
        'publish-at': { type: 'string' },
      },
    });
  } catch (e) {
    console.error(`${(e as Error).message}\n${USAGE}`);
    return 2;
  }
  const { values, positionals: dirs } = args;
  const emitFile = values['emit-sql'];
  if (dirs.length !== 1 || (emitFile !== undefined && (values['dry-run'] || values.yes))) {
    console.error(USAGE);
    return 2;
  }
  let publishAt: Date | undefined;
  if (values['publish-at'] !== undefined) {
    publishAt = parseInstant(values['publish-at'].trim());
    if (!publishAt) {
      console.error(
        `--publish-at must be an ISO date or date-time with a time zone, e.g. 2026-01-06T09:00:00Z\n${USAGE}`,
      );
      return 2;
    }
  }
  const dryRun = values['dry-run'] ?? false;

  // Emitting SQL never touches a database, so it needs no DATABASE_URL and has no production guard.
  const env = emitFile === undefined ? loadEnv() : undefined;
  if (env && isProduction(env) && !values.yes) {
    console.error(
      'Refusing to import: this is production (NODE_ENV, which defaults to production when unset, or a database that is not on this machine). Pass --yes to confirm.',
    );
    return 1;
  }

  const read = await readContent(dirs[0]!);
  if (!read.ok) {
    console.error(`${read.errors.length} problem(s) found, nothing was written:\n${formatErrors(read.errors)}`);
    return 1;
  }
  const courses = publishAt ? withPublishAt(read.courses, publishAt) : read.courses;

  if (emitFile !== undefined) {
    await writeFile(emitFile, emitSql(courses));
    console.log(`Wrote ${emitFile}: ${courses.length} course(s). Run it in the SQL editor; it is safe to run again.`);
    return 0;
  }

  const conn = connectDb(env!.DATABASE_URL, 1, undefined, 120_000);
  try {
    const reports: CourseReport[] = [];
    for (const course of courses) {
      reports.push(await (dryRun ? planCourseImport(conn.db, course) : importCourse(conn.db, course)));
    }
    console.log(formatReport(reports, dryRun));
    return 0;
  } finally {
    await conn.close();
  }
}
