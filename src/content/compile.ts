// The one place the importer calls the Markdown compiler (src/content/markdown.ts).
export { compileLesson, LessonFormatError } from './markdown.js';
export type { CompiledLesson } from './markdown.js';
export type { Block, LessonHeading as Heading } from './blocks.js';
import type { compileLesson } from './markdown.js';
export type CompileLesson = typeof compileLesson;
