import { sql } from 'drizzle-orm';
import type { Database } from './index.js';
import { courses } from '../models/courseModel.js';
import { modules } from '../models/moduleModel.js';
import { compileLesson } from '../content/markdown.js';
import { lessons } from '../models/lessonModel.js';

// A small sample course for development and tests. Safe to run again: rows are matched by slug
// and updated in place. Not real content; never run it against the production database.
const SAMPLE = {
  course: {
    slug: 'sample-system-design',
    title: 'Sample: System Design',
    summary: 'A sample course used in development. Not real content.',
    status: 'open' as const,
    position: 0,
  },
  modules: [
    {
      position: 1,
      slug: 'foundations',
      title: 'Foundations',
      summary: 'The words and numbers every design discussion uses.',
      lessons: [
        {
          slug: 'what-system-design-is',
          title: 'What system design is',
          summary: 'Choosing the parts of a system and how they talk, under real limits.',
          bodyMd:
            '# What system design is\n\nSystem design is choosing the parts of a system and how they talk to each other, so that it keeps working as load grows.\n\n## Why it matters\n\nEvery choice trades one limit for another: speed for cost, simplicity for scale.',
          published: true,
        },
        {
          slug: 'latency-and-throughput',
          title: 'Latency and throughput',
          summary: 'How long one request takes, and how many fit in a second.',
          bodyMd:
            '# Latency and throughput\n\nLatency is how long one request takes. Throughput is how many requests finish each second.\n\n## They are different\n\nA system can have low latency and low throughput at the same time.',
          published: true,
        },
      ],
    },
    {
      position: 2,
      slug: 'storage',
      title: 'Storage',
      summary: 'How data is kept, found and copied.',
      lessons: [
        {
          slug: 'how-databases-store-data',
          title: 'How databases store data',
          summary: 'Pages, indexes and logs.',
          bodyMd:
            '# How databases store data\n\nA database keeps rows in fixed-size pages on disk and uses indexes to find them without reading everything.',
          published: true,
        },
        {
          slug: 'replication-draft',
          title: 'Replication (draft)',
          summary: 'A draft lesson: never served.',
          bodyMd: '# Replication\n\nDraft.',
          published: false,
        },
      ],
    },
  ],
};

export async function seedSampleCourse(db: Database) {
  return db.transaction(async (tx) => {
    const [course] = await tx
      .insert(courses)
      .values(SAMPLE.course)
      .onConflictDoUpdate({
        target: courses.slug,
        set: {
          title: SAMPLE.course.title,
          summary: SAMPLE.course.summary,
          status: SAMPLE.course.status,
          updatedAt: sql`now()`,
        },
      })
      .returning({ id: courses.id });

    let lessonCount = 0;
    for (const m of SAMPLE.modules) {
      const [mod] = await tx
        .insert(modules)
        .values({ courseId: course!.id, position: m.position, slug: m.slug, title: m.title, summary: m.summary })
        .onConflictDoUpdate({
          target: [modules.courseId, modules.slug],
          set: { position: m.position, title: m.title, summary: m.summary, updatedAt: sql`now()` },
        })
        .returning({ id: modules.id });

      for (const [i, l] of m.lessons.entries()) {
        let compiled: ReturnType<typeof compileLesson>;
        try {
          compiled = compileLesson(l.bodyMd);
        } catch (e) {
          throw new Error(`sample lesson ${l.slug}: ${(e as Error).message}`, { cause: e });
        }
        const { blocks, headings, readingMinutes } = compiled;
        const values = {
          moduleId: mod!.id,
          position: i + 1,
          title: l.title,
          summary: l.summary,
          bodyMd: l.bodyMd,
          bodyBlocks: blocks,
          headings,
          readingMinutes,
          publishedAt: l.published ? new Date('2026-12-01T00:00:00Z') : null,
        };
        await tx
          .insert(lessons)
          .values({ courseId: course!.id, slug: l.slug, ...values })
          .onConflictDoUpdate({ target: [lessons.courseId, lessons.slug], set: { ...values, updatedAt: sql`now()` } });
        lessonCount++;
      }
    }
    return { course: SAMPLE.course.slug, modules: SAMPLE.modules.length, lessons: lessonCount };
  });
}
