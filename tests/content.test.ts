import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

// The model layer is stubbed: these tests cover routing, validation, response shape and caching.
vi.mock('../src/models/courseModel.js', () => ({ listCourses: vi.fn(), findCourseBySlug: vi.fn() }));
vi.mock('../src/models/moduleModel.js', () => ({ findCourseContents: vi.fn() }));
vi.mock('../src/models/lessonModel.js', () => ({ findPublishedLesson: vi.fn() }));

const { listCourses } = await import('../src/models/courseModel.js');
const { findCourseContents } = await import('../src/models/moduleModel.js');
const { findPublishedLesson } = await import('../src/models/lessonModel.js');
const { testApp } = await import('./helpers.js');

const CACHE = 'public, max-age=60, s-maxage=300';
const app = testApp();

const contents = {
  course: { slug: 'sd', title: 'SD', summary: 's', status: 'open' as const, id: 7, secret: 'x' },
  modules: [
    {
      position: 1,
      slug: 'm1',
      title: 'M1',
      summary: '',
      lessons: [{ slug: 'l1', title: 'L1', summary: '', isFree: true, readingMinutes: 3 }],
    },
  ],
};
const lessonRow = {
  lesson: {
    id: 99,
    courseId: 7,
    moduleId: 3,
    position: 1,
    slug: 'l1',
    title: 'L1',
    summary: 'sum',
    isFree: true,
    bodyMd: '# L1\n\nText',
    bodyBlocks: [{ type: 'paragraph', text: 'Text' }],
    headings: [{ id: 'h', level: 2, text: 'H' }],
    readingMinutes: 3,
    publishedAt: new Date('2026-01-01T00:00:00Z'),
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-02T00:00:00Z'),
  },
  module: { position: 1, slug: 'm1', title: 'M1' },
  previous: null,
  next: { slug: 'l2', title: 'L2' },
};

beforeEach(() => vi.resetAllMocks());

describe('GET /v1/courses', () => {
  it('lists courses with explicit fields and cache headers', async () => {
    vi.mocked(listCourses).mockResolvedValue([
      { slug: 'sd', title: 'SD', summary: 's', status: 'open', lessonCount: 2, id: 1 } as never,
    ]);
    const res = await request(app).get('/v1/courses');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe(CACHE);
    expect(res.headers.etag).toBeTruthy();
    expect(res.body).toEqual({
      courses: [{ slug: 'sd', title: 'SD', summary: 's', status: 'open', lessonCount: 2 }],
    });
  });

  it('answers 304 to a matching If-None-Match, and 200 to a stale one', async () => {
    vi.mocked(listCourses).mockResolvedValue([]);
    const first = await request(app).get('/v1/courses');
    const etag = first.headers.etag as string;
    const hit = await request(app).get('/v1/courses').set('If-None-Match', etag);
    expect(hit.status).toBe(304);
    expect(hit.text).toBe('');
    expect(hit.headers['cache-control']).toBe(CACHE);
    const miss = await request(app).get('/v1/courses').set('If-None-Match', 'W/"stale"');
    expect(miss.status).toBe(200);
  });
});

describe('GET /v1/courses/:course', () => {
  it('returns the course and its contents without internal fields', async () => {
    vi.mocked(findCourseContents).mockResolvedValue(contents as never);
    const res = await request(app).get('/v1/courses/sd');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe(CACHE);
    expect(findCourseContents).toHaveBeenCalledWith(expect.anything(), 'sd');
    expect(res.body.course).toEqual({ slug: 'sd', title: 'SD', summary: 's', status: 'open' });
    expect(res.body.modules[0].lessons[0]).toEqual({
      slug: 'l1',
      title: 'L1',
      summary: '',
      isFree: true,
      readingMinutes: 3,
    });
  });

  it('404s for an unknown course, marked no-store', async () => {
    vi.mocked(findCourseContents).mockResolvedValue(undefined);
    const res = await request(app).get('/v1/courses/nope');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it.each(['Bad_Slug', 'UPPER', 'a--b', '-a', 'a-', 'x'.repeat(101)])('400s on the slug %s', async (slug) => {
    const res = await request(app).get(`/v1/courses/${slug}`);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('bad_request');
    expect(findCourseContents).not.toHaveBeenCalled();
  });
});

describe('GET /v1/courses/:course/lessons/:lesson', () => {
  it('returns the lesson with bodyMd as body and no internal ids', async () => {
    vi.mocked(findPublishedLesson).mockResolvedValue(lessonRow as never);
    const res = await request(app).get('/v1/courses/sd/lessons/l1');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe(CACHE);
    expect(findPublishedLesson).toHaveBeenCalledWith(expect.anything(), 'sd', 'l1');
    expect(res.body).toEqual({
      course: 'sd',
      module: { position: 1, slug: 'm1', title: 'M1' },
      lesson: {
        slug: 'l1',
        title: 'L1',
        summary: 'sum',
        isFree: true,
        locked: false,
        readingMinutes: 3,
        headings: [{ id: 'h', level: 2, text: 'H' }],
        body: '# L1\n\nText',
        blocks: [{ type: 'paragraph', text: 'Text' }],
        publishedAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
      previous: null,
      next: { slug: 'l2', title: 'L2' },
    });
  });

  it('sends an empty blocks list when none are compiled yet', async () => {
    vi.mocked(findPublishedLesson).mockResolvedValue({
      ...lessonRow,
      lesson: { ...lessonRow.lesson, bodyBlocks: [] },
    } as never);
    const res = await request(app).get('/v1/courses/sd/lessons/l1');
    expect(res.body.lesson.blocks).toEqual([]);
    expect(res.body.lesson.body).toBe('# L1\n\nText');
  });

  it('sends no body for a lesson that is not free', async () => {
    vi.mocked(findPublishedLesson).mockResolvedValue({
      ...lessonRow,
      lesson: { ...lessonRow.lesson, isFree: false },
    } as never);
    const res = await request(app).get('/v1/courses/sd/lessons/l1');
    expect(res.status).toBe(200);
    expect(res.body.lesson.locked).toBe(true);
    expect(res.body.lesson.body).toBeNull();
    expect(res.body.lesson.blocks).toEqual([]);
    expect(JSON.stringify(res.body)).not.toContain('Text');
  });

  it('answers the same CORS header to every origin, without credentials', async () => {
    vi.mocked(listCourses).mockResolvedValue([]);
    for (const origin of [undefined, 'https://tech.katta.cc', 'https://other.example']) {
      const req = request(app).get('/v1/courses');
      const res = await (origin ? req.set('Origin', origin) : req);
      expect(res.headers['access-control-allow-origin']).toBe('*');
      expect(res.headers['access-control-allow-credentials']).toBeUndefined();
    }
  });

  it('answers 304 to a matching If-None-Match', async () => {
    vi.mocked(findPublishedLesson).mockResolvedValue(lessonRow as never);
    const first = await request(app).get('/v1/courses/sd/lessons/l1');
    const res = await request(app)
      .get('/v1/courses/sd/lessons/l1')
      .set('If-None-Match', first.headers.etag as string);
    expect(res.status).toBe(304);
  });

  it('404s for an unknown or unpublished lesson', async () => {
    vi.mocked(findPublishedLesson).mockResolvedValue(undefined);
    const res = await request(app).get('/v1/courses/sd/lessons/draft');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
  });

  it('400s on a bad course or lesson slug', async () => {
    expect((await request(app).get('/v1/courses/BAD/lessons/l1')).status).toBe(400);
    expect((await request(app).get('/v1/courses/sd/lessons/Bad_One')).status).toBe(400);
    expect(findPublishedLesson).not.toHaveBeenCalled();
  });
});
