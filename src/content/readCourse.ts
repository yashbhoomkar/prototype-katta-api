import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml, YAMLParseError } from 'yaml';
import type { z } from 'zod';
import { compileLesson, LessonFormatError, type Block, type CompileLesson, type Heading } from './compile.js';
import { courseFileSchema, lessonFrontMatterSchema, moduleFileSchema, slugSchema } from './schema.js';

// Reads a course folder into plain data, checking everything on the way. Nothing here touches
// the database, so a bad folder is rejected before any write.

export interface ContentError {
  file: string; // relative to the folder given to the CLI
  line?: number; // 1-based line in that file, when known
  message: string;
}

export interface LessonInput {
  file: string;
  slug: string;
  position: number;
  title: string;
  summary: string;
  isFree: boolean;
  publishedAt: Date | null;
  bodyMd: string;
  blocks: Block[];
  headings: Heading[];
  readingMinutes: number;
}

export interface ModuleInput {
  file: string;
  position: number;
  slug: string;
  title: string;
  summary: string;
  lessons: LessonInput[];
}

export interface CourseInput {
  slug: string;
  title: string;
  summary: string;
  status: 'open' | 'coming_soon';
  position: number;
  modules: ModuleInput[];
}

export type ReadResult = { ok: true; courses: CourseInput[] } | { ok: false; errors: ContentError[] };

class Errors {
  readonly list: ContentError[] = [];
  add(file: string, message: string, line?: number) {
    this.list.push(line === undefined ? { file, message } : { file, line, message });
  }
  zod(file: string, error: z.ZodError) {
    for (const i of error.issues) {
      const where = i.path.join('.');
      this.add(file, where ? `${where}: ${i.message}` : i.message);
    }
  }
}

const isSlug = (s: string) => slugSchema.safeParse(s).success;

// "01-foundations" → { position: 1, slug: "foundations" }. At most three digits, so a date-like
// prefix (20260105-intro.md) is reported as a bad name instead of as millions of missing numbers.
function numbered(name: string): { position: number; slug: string } | undefined {
  const m = /^(\d{1,3})-(.+)$/.exec(name);
  return m && isSlug(m[2]!) ? { position: Number(m[1]), slug: m[2]! } : undefined;
}

// `dir` is one course (it holds course.yaml) or a folder of courses (each subfolder holds one).
export async function readContent(dir: string, opts: { compile?: CompileLesson } = {}): Promise<ReadResult> {
  const compile = opts.compile ?? compileLesson;
  const errors = new Errors();
  const root = path.resolve(dir);

  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return { ok: false, errors: [{ file: dir, message: 'Folder not found' }] };
  }

  const subdirs = (list: typeof entries) =>
    list
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort();
  const courseDirs = entries.some((e) => e.isFile() && e.name === 'course.yaml')
    ? [root]
    : (
        await Promise.all(
          subdirs(entries).map(async (n) => {
            const dirPath = path.join(root, n);
            return (await stat(path.join(dirPath, 'course.yaml')).catch(() => null)) ? dirPath : null;
          }),
        )
      ).filter((d): d is string => d !== null);

  const rel = (p: string) => path.relative(root, p) || '.';
  const found = await Promise.all(courseDirs.map((d) => readCourseDir(d, rel, compile, errors)));
  const courses = found.filter((c): c is CourseInput => c !== undefined);

  const seen = new Set<string>();
  for (const c of courses) {
    if (seen.has(c.slug)) errors.add('.', `Two courses use the slug "${c.slug}"`);
    seen.add(c.slug);
  }
  // Postgres cannot store NUL, and the SQL script cannot quote it: report it with its file.
  for (const c of courses) {
    const nul = (file: string, ...texts: string[]) =>
      texts.some((t) => t.includes('\0')) && errors.add(file, 'The NUL character is not allowed');
    nul('course.yaml', c.slug, c.title, c.summary);
    for (const m of c.modules) {
      nul(m.file, m.slug, m.title, m.summary);
      for (const l of m.lessons) nul(l.file, l.slug, l.title, l.summary);
    }
  }
  if (courseDirs.length === 0) errors.add('.', 'No course found: expected course.yaml here or in a subfolder');

  return errors.list.length ? { ok: false, errors: errors.list } : { ok: true, courses };
}

// Parses YAML text and checks it against a schema. `lineOffset` maps lines of the text to lines
// of the file it came from.
function parseYamlWith<S extends z.ZodType>(
  text: string,
  file: string,
  schema: S,
  errors: Errors,
  lineOffset = 0,
): z.output<S> | undefined {
  let data: unknown;
  try {
    data = parseYaml(text) ?? {};
  } catch (e) {
    if (!(e instanceof YAMLParseError)) throw e;
    errors.add(file, e.message.split('\n')[0]!, (e.linePos?.[0].line ?? 1) + lineOffset);
    return undefined;
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    errors.zod(file, parsed.error);
    return undefined;
  }
  return parsed.data;
}

async function readYamlFile<S extends z.ZodType>(
  abs: string,
  file: string,
  schema: S,
  errors: Errors,
): Promise<z.output<S> | undefined> {
  let text: string;
  try {
    text = await readFile(abs, 'utf8');
  } catch {
    errors.add(file, 'File is missing');
    return undefined;
  }
  return parseYamlWith(text, file, schema, errors);
}

// Positions must be 1, 2, 3… with no gaps and no repeats.
function checkPositions(items: { position: number; file: string }[], what: string, where: string, errors: Errors) {
  const seen = new Map<number, string>();
  for (const it of items) {
    const first = seen.get(it.position);
    if (first) errors.add(it.file, `${what} number ${it.position} is already used by ${first}`);
    else seen.set(it.position, it.file);
  }
  if (seen.has(0)) errors.add(seen.get(0)!, `${what} numbers start at 1, not 0`);
  const max = Math.max(0, ...seen.keys());
  for (let n = 1; n <= max; n++) {
    if (!seen.has(n))
      errors.add(where, `${what} numbers skip ${n} (found up to ${max}); renumber so they run 1, 2, 3…`);
  }
}

// Reports each name the second time it is seen.
function checkUnique(items: { slug: string; file: string }[], what: string, errors: Errors) {
  const seen = new Map<string, string>();
  for (const it of items) {
    const first = seen.get(it.slug);
    if (first) errors.add(it.file, `${what} slug "${it.slug}" is already used by ${first}`);
    else seen.set(it.slug, it.file);
  }
}

async function readCourseDir(
  courseDir: string,
  rel: (p: string) => string,
  compile: CompileLesson,
  errors: Errors,
): Promise<CourseInput | undefined> {
  const front = await readYamlFile(
    path.join(courseDir, 'course.yaml'),
    rel(path.join(courseDir, 'course.yaml')),
    courseFileSchema,
    errors,
  );

  const moduleDirs = (await readdir(courseDir, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort();
  const modules = (
    await Promise.all(moduleDirs.map((name) => readModuleDir(path.join(courseDir, name), name, rel, compile, errors)))
  ).filter((m): m is ModuleInput => m !== undefined);

  checkPositions(modules, 'Module', rel(courseDir), errors);
  checkUnique(modules, 'Module', errors);
  checkUnique(
    modules.flatMap((m) => m.lessons),
    'Lesson',
    errors,
  );
  if (!front) return undefined;
  return { ...front, modules: modules.sort((a, b) => a.position - b.position) };
}

async function readModuleDir(
  moduleDir: string,
  name: string,
  rel: (p: string) => string,
  compile: CompileLesson,
  errors: Errors,
): Promise<ModuleInput | undefined> {
  const file = rel(moduleDir);
  const n = numbered(name);
  if (!n) {
    errors.add(
      file,
      'Module folders are named NN-slug, e.g. 01-foundations (slug: lowercase letters, digits, single hyphens)',
    );
    return undefined;
  }

  const meta = await readYamlFile(
    path.join(moduleDir, 'module.yaml'),
    rel(path.join(moduleDir, 'module.yaml')),
    moduleFileSchema,
    errors,
  );
  const names = (await readdir(moduleDir, { withFileTypes: true }))
    .filter((e) => e.isFile() && e.name.endsWith('.md'))
    .map((e) => e.name)
    .sort();
  const lessons = (
    await Promise.all(names.map((f) => readLesson(path.join(moduleDir, f), f, rel, compile, errors)))
  ).filter((l): l is LessonInput => l !== undefined);

  checkPositions(lessons, 'Lesson', file, errors);
  if (!meta) return undefined;
  return {
    file,
    position: n.position,
    slug: n.slug,
    title: meta.title,
    summary: meta.summary,
    lessons: lessons.sort((a, b) => a.position - b.position),
  };
}

const FENCE = /^---[ \t]*$/;

async function readLesson(
  abs: string,
  name: string,
  rel: (p: string) => string,
  compile: CompileLesson,
  errors: Errors,
): Promise<LessonInput | undefined> {
  const file = rel(abs);
  const n = numbered(name.slice(0, -'.md'.length));
  if (!n) {
    errors.add(file, 'Lesson files are named NN-slug.md, e.g. 01-what-is-a-cache.md');
    return undefined;
  }

  const text = (await readFile(abs, 'utf8')).replace(/^\u{FEFF}/u, '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const end = FENCE.test(lines[0]!) ? lines.findIndex((l, i) => i > 0 && FENCE.test(l)) : -1;
  if (end === -1) {
    errors.add(file, 'Missing front matter: the file must start with a --- block holding title and is_free', 1);
    return undefined;
  }

  const before = errors.list.length;
  const fm = parseYamlWith(lines.slice(1, end).join('\n'), file, lessonFrontMatterSchema, errors, 1);

  // The body, minus the blank lines after the front matter. `start` maps the compiler's line
  // numbers back to lines of the file.
  let start = end + 1;
  while (start < lines.length && lines[start]!.trim() === '') start++;
  const bodyMd = lines.slice(start).join('\n').trimEnd();

  let compiled: ReturnType<CompileLesson> | undefined;
  try {
    compiled = compile(bodyMd);
  } catch (e) {
    if (!(e instanceof LessonFormatError)) throw e;
    errors.add(file, e.detail, e.line + start);
  }
  if (!fm || !compiled || errors.list.length > before) return undefined;

  return {
    file,
    slug: fm.slug ?? n.slug,
    position: n.position,
    title: fm.title,
    summary: fm.summary,
    isFree: fm.is_free,
    publishedAt: fm.published_at,
    bodyMd,
    ...compiled,
  };
}
