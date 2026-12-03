import { isDeepStrictEqual } from 'node:util';
import { eq, inArray, sql } from 'drizzle-orm';
import type { Database } from '../db/index.js';
import { courses } from '../models/courseModel.js';
import { lessonRevisions, lessons } from '../models/lessonModel.js';
import { modules } from '../models/moduleModel.js';
import type { CourseInput, LessonInput, ModuleInput } from './readCourse.js';

// Writes one course folder into the database. The work is split in two so a dry run can share it:
//   planCourse   reads the course's existing rows (three queries) and compares them with the folder in memory;
//   applyPlan    writes only what differs, in a fixed number of batched statements.
// importCourse runs both inside one transaction, so a failure leaves the database as it was.
// Nothing is ever deleted: rows that exist but are not in the folder are reported as missing.

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];
type Executor = Database | Tx;

export interface Counts {
  created: number;
  updated: number;
  unchanged: number;
}

export interface CourseReport {
  slug: string;
  course: 'created' | 'updated' | 'unchanged';
  modules: Counts;
  lessons: Counts;
  revisions: number; // lesson_revisions rows written
  missingModules: string[]; // in the database, not in the folder
  missingLessons: string[];
}

// Rows are batched so one statement never nears Postgres's 65,535 parameter limit.
const BATCH = 500;
// Lessons that must move are parked above any real position while others take their place.
const PARK_BASE = 1_000_000;
const IMPORTER = 'import';

const chunks = <T>(items: T[]): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += BATCH) out.push(items.slice(i, i + BATCH));
  return out;
};

type CourseRow = typeof courses.$inferSelect;
type ModuleRow = typeof modules.$inferSelect;
type LessonRow = Pick<
  typeof lessons.$inferSelect,
  | 'id'
  | 'moduleId'
  | 'position'
  | 'slug'
  | 'title'
  | 'summary'
  | 'isFree'
  | 'bodyMd'
  | 'bodyBlocks'
  | 'headings'
  | 'readingMinutes'
  | 'publishedAt'
>;

interface Plan {
  input: CourseInput;
  existing?: CourseRow;
  courseChanged: boolean;
  modules: { input: ModuleInput; existing?: ModuleRow; changed: boolean }[];
  lessons: {
    input: LessonInput;
    modulePosition: number;
    existing?: LessonRow;
    moved: boolean; // module or position differs
    changed: boolean; // anything differs
    revision: boolean; // title or body differs, so a revision is written
  }[];
  missingModules: ModuleRow[];
  missingLessons: LessonRow[];
  report: CourseReport;
}

// What jsonb would hand back: no undefined keys. Its key order is not kept either, so values are
// compared structurally rather than as text.
const sameJson = (stored: unknown, wanted: unknown) => isDeepStrictEqual(stored, JSON.parse(JSON.stringify(wanted)));

async function planCourse(db: Executor, input: CourseInput): Promise<Plan> {
  const [existing] = await db.select().from(courses).where(eq(courses.slug, input.slug)).limit(1);
  const [moduleRows, lessonRows] = existing
    ? [
        await db.select().from(modules).where(eq(modules.courseId, existing.id)),
        await db
          .select({
            id: lessons.id,
            moduleId: lessons.moduleId,
            position: lessons.position,
            slug: lessons.slug,
            title: lessons.title,
            summary: lessons.summary,
            isFree: lessons.isFree,
            bodyMd: lessons.bodyMd,
            bodyBlocks: lessons.bodyBlocks,
            headings: lessons.headings,
            readingMinutes: lessons.readingMinutes,
            publishedAt: lessons.publishedAt,
          })
          .from(lessons)
          .where(eq(lessons.courseId, existing.id)),
      ]
    : [[], []];

  const modulesByPosition = new Map(moduleRows.map((m) => [m.position, m]));
  const modulePositionById = new Map(moduleRows.map((m) => [m.id, m.position]));
  const lessonsBySlug = new Map(lessonRows.map((l) => [l.slug, l]));

  const courseChanged =
    !existing ||
    existing.title !== input.title ||
    existing.summary !== input.summary ||
    existing.status !== input.status ||
    existing.position !== input.position;

  const plannedModules = input.modules.map((m) => {
    const row = modulesByPosition.get(m.position);
    return {
      input: m,
      existing: row,
      changed: !row || row.slug !== m.slug || row.title !== m.title || row.summary !== m.summary,
    };
  });

  const plannedLessons = input.modules.flatMap((m) =>
    m.lessons.map((l) => {
      const row = lessonsBySlug.get(l.slug);
      const moved = !row || modulePositionById.get(row.moduleId) !== m.position || row.position !== l.position;
      const revision = !row || row.title !== l.title || row.bodyMd !== l.bodyMd;
      const changed =
        moved ||
        revision ||
        row.summary !== l.summary ||
        row.isFree !== l.isFree ||
        row.readingMinutes !== l.readingMinutes ||
        // An empty front-matter date leaves the stored one alone (a lesson published by hand stays published).
        (l.publishedAt !== null && row.publishedAt?.getTime() !== l.publishedAt.getTime()) ||
        !sameJson(row.bodyBlocks, l.blocks) ||
        !sameJson(row.headings, l.headings);
      return { input: l, modulePosition: m.position, existing: row, moved, changed, revision };
    }),
  );

  const plannedModulePositions = new Set(input.modules.map((m) => m.position));
  const plannedSlugs = new Set(plannedLessons.map((l) => l.input.slug));
  const missingModules = moduleRows.filter((m) => !plannedModulePositions.has(m.position));
  const missingLessons = lessonRows.filter((l) => !plannedSlugs.has(l.slug));

  const count = <T>(items: T[], isNew: (t: T) => boolean, isChanged: (t: T) => boolean): Counts => {
    const created = items.filter(isNew).length;
    const updated = items.filter((t) => !isNew(t) && isChanged(t)).length;
    return { created, updated, unchanged: items.length - created - updated };
  };

  return {
    input,
    existing,
    courseChanged,
    modules: plannedModules,
    lessons: plannedLessons,
    missingModules,
    missingLessons,
    report: {
      slug: input.slug,
      course: !existing ? 'created' : courseChanged ? 'updated' : 'unchanged',
      modules: count(
        plannedModules,
        (m) => !m.existing,
        (m) => m.changed,
      ),
      lessons: count(
        plannedLessons,
        (l) => !l.existing,
        (l) => l.changed,
      ),
      revisions: plannedLessons.filter((l) => l.revision).length,
      missingModules: missingModules.map((m) => m.slug),
      missingLessons: missingLessons.map((l) => l.slug),
    },
  };
}

// `excluded.<column>`: the value the INSERT tried to write, used by ON CONFLICT DO UPDATE.
const excluded = (column: string) => sql`excluded.${sql.identifier(column)}`;

async function applyPlan(tx: Tx, plan: Plan): Promise<void> {
  const { input } = plan;

  // 1. The course.
  let courseId = plan.existing?.id;
  if (plan.courseChanged) {
    const [row] = await tx
      .insert(courses)
      .values({
        slug: input.slug,
        title: input.title,
        summary: input.summary,
        status: input.status,
        position: input.position,
      })
      .onConflictDoUpdate({
        target: courses.slug,
        set: {
          title: excluded('title'),
          summary: excluded('summary'),
          status: excluded('status'),
          position: excluded('position'),
          updatedAt: sql`now()`,
        },
      })
      .returning({ id: courses.id });
    courseId = row!.id;
  }
  if (courseId === undefined) throw new Error('unreachable: course has no id');

  // 2. Modules, matched by position. A module whose slug changes first gets a placeholder slug,
  // so two modules can swap slugs without tripping the unique (course, slug) constraint.
  const changedModules = plan.modules.filter((m) => m.changed);
  const renamed = changedModules.filter((m) => m.existing && m.existing.slug !== m.input.slug);
  if (renamed.length) {
    await tx
      .update(modules)
      .set({ slug: sql`'import-tmp-' || ${modules.id}` })
      .where(
        inArray(
          modules.id,
          renamed.map((m) => m.existing!.id),
        ),
      );
  }
  const moduleIds = new Map<number, number>(); // position → id
  for (const m of plan.modules) if (m.existing) moduleIds.set(m.input.position, m.existing.id);
  for (const batch of chunks(changedModules)) {
    const rows = await tx
      .insert(modules)
      .values(
        batch.map((m) => ({
          courseId: courseId!,
          position: m.input.position,
          slug: m.input.slug,
          title: m.input.title,
          summary: m.input.summary,
        })),
      )
      .onConflictDoUpdate({
        target: [modules.courseId, modules.position],
        set: {
          slug: excluded('slug'),
          title: excluded('title'),
          summary: excluded('summary'),
          updatedAt: sql`now()`,
        },
      })
      .returning({ id: modules.id, position: modules.position });
    for (const r of rows) moduleIds.set(r.position, r.id);
  }

  // 3. Make room. A lesson occupies one (module, position) slot, and the order in a batched
  // upsert is not under our control, so before writing, lessons that change slot are parked at a
  // position no real lesson uses, and missing lessons sitting where a folder lesson belongs are
  // moved to the end of their module. Missing lessons are never deleted.
  const taken = new Map<number, Set<number>>(); // module position → positions the folder uses
  for (const l of plan.lessons) {
    let set = taken.get(l.modulePosition);
    if (!set) taken.set(l.modulePosition, (set = new Set()));
    set.add(l.input.position);
  }
  const moduleIdToPosition = new Map([...moduleIds].map(([position, id]) => [id, position]));
  const highest = new Map<number, number>(); // module position → highest position in use
  for (const [position, set] of taken) highest.set(position, Math.max(...set));
  for (const l of [...plan.lessons.map((p) => p.existing), ...plan.missingLessons]) {
    const mp = l && moduleIdToPosition.get(l.moduleId);
    if (mp !== undefined) highest.set(mp, Math.max(highest.get(mp) ?? 0, l!.position));
  }

  const moves: { id: number; position: number }[] = [];
  for (const l of plan.lessons)
    if (l.existing && l.moved) moves.push({ id: l.existing.id, position: PARK_BASE + l.existing.id });
  for (const l of plan.missingLessons) {
    const mp = moduleIdToPosition.get(l.moduleId);
    if (mp !== undefined && taken.get(mp)?.has(l.position)) {
      const next = highest.get(mp)! + 1;
      highest.set(mp, next);
      moves.push({ id: l.id, position: next });
    }
  }
  for (const batch of chunks(moves)) {
    const values = sql.join(
      batch.map((m) => sql`(${m.id}::int, ${m.position}::int)`),
      sql`, `,
    );
    await tx.execute(
      sql`update ${lessons} set position = v.position, updated_at = now() from (values ${values}) as v(id, position) where ${lessons.id} = v.id`,
    );
  }

  // 4. Lessons, matched by (course, slug): only new or changed ones are sent.
  const toWrite = plan.lessons.filter((l) => l.changed);
  const lessonIds = new Map<string, number>();
  for (const batch of chunks(toWrite)) {
    const rows = await tx
      .insert(lessons)
      .values(
        batch.map((l) => ({
          courseId: courseId!,
          moduleId: moduleIds.get(l.modulePosition)!,
          position: l.input.position,
          slug: l.input.slug,
          title: l.input.title,
          summary: l.input.summary,
          isFree: l.input.isFree,
          bodyMd: l.input.bodyMd,
          bodyBlocks: l.input.blocks,
          headings: l.input.headings,
          readingMinutes: l.input.readingMinutes,
          publishedAt: l.input.publishedAt,
        })),
      )
      .onConflictDoUpdate({
        target: [lessons.courseId, lessons.slug],
        set: {
          moduleId: excluded('module_id'),
          position: excluded('position'),
          title: excluded('title'),
          summary: excluded('summary'),
          isFree: excluded('is_free'),
          bodyMd: excluded('body_md'),
          bodyBlocks: excluded('body_blocks'),
          headings: excluded('headings'),
          readingMinutes: excluded('reading_minutes'),
          publishedAt: sql`coalesce(excluded.published_at, ${lessons.publishedAt})`,
          updatedAt: sql`now()`,
        },
      })
      .returning({ id: lessons.id, slug: lessons.slug });
    for (const r of rows) lessonIds.set(r.slug, r.id);
  }

  // 5. A revision for each lesson whose title or body changed (or that is new).
  const revisions = plan.lessons.filter((l) => l.revision);
  for (const batch of chunks(revisions)) {
    await tx.insert(lessonRevisions).values(
      batch.map((l) => ({
        lessonId: lessonIds.get(l.input.slug)!,
        title: l.input.title,
        bodyMd: l.input.bodyMd,
        savedBy: IMPORTER,
      })),
    );
  }
}

// What would change, without writing anything.
export async function planCourseImport(db: Database, input: CourseInput): Promise<CourseReport> {
  return (await planCourse(db, input)).report;
}

// Imports one course in a single transaction. The advisory lock makes two imports of the same
// course take turns, and the existing rows are read after the lock so the diff is never stale.
export async function importCourse(db: Database, input: CourseInput): Promise<CourseReport> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`content-import:${input.slug}`}, 0))`);
    const plan = await planCourse(tx, input);
    await applyPlan(tx, plan);
    return plan.report;
  });
}
