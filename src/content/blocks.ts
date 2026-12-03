import { z } from 'zod';

// The shapes a lesson is stored as (lessons.body_blocks) and served as. Pure data: no database,
// no parsing. src/content/markdown.ts builds these from Markdown.
//
// Inline text (`text`, `items`, ...) stays a Markdown string with bold, italic,
// code and links. The website renders it; there is no inline tree. Raw HTML is rejected at
// compile time, so the website never has to sanitise it.

const text = z.string().trim().min(1);

// Images are local paths or http(s) URLs. No javascript:, data:, protocol-relative (`//host`,
// `/\host`) or backslash sources.
export const isSafeImageSrc = (src: string) =>
  /^(https?:\/\/|\/(?![/\\]))/i.test(src) && !src.includes('\\') && !hasEntity(src.split('?', 1)[0]!);

// An entity (`&#47;`, `&colon;`) could spell a character that changes what a target means.
const hasEntity = (s: string) => /&(#\w+|[a-z]+);/i.test(s);

// Link targets: no scheme (a relative or #anchor link), or http, https or mailto. Anything
// with an entity (`&colon;`, `&#106;`) before the path could hide a scheme, so it is refused.
export function isSafeLinkHref(href: string): boolean {
  const target = href.replace(/[\s\p{Cc}]/gu, '');
  if (/^[/\\]{2}/.test(target) || /^\\/.test(target)) return false;
  const head = target.slice(0, target.search(/[/?#]|$/));
  // `#` can open an entity (`&#106;`), so look for one before the first / or ? as well.
  if (!target.startsWith('#') && hasEntity(target.slice(0, target.search(/[/?]|$/)))) return false;
  return !head.includes(':') || /^(https?|mailto):/i.test(head);
}

export const paragraphBlock = z.strictObject({ type: z.literal('paragraph'), text });

export const headingBlock = z.strictObject({
  type: z.literal('heading'),
  level: z.union([z.literal(2), z.literal(3), z.literal(4)]),
  text,
  id: text,
});

export const codeBlock = z.strictObject({ type: z.literal('code'), lang: text, code: z.string() });

export const CALLOUT_KINDS = ['note', 'tip', 'warning'] as const;
export const calloutBlock = z.strictObject({
  type: z.literal('callout'),
  kind: z.enum(CALLOUT_KINDS),
  text,
});

export const imageBlock = z.strictObject({
  type: z.literal('image'),
  src: z.string().refine(isSafeImageSrc, 'must be a /path or an http(s) URL'),
  alt: text,
});

export const listBlock = z.strictObject({
  type: z.literal('list'),
  ordered: z.boolean(),
  items: z.array(text).min(1),
});

export const blockSchema = z.discriminatedUnion('type', [
  paragraphBlock,
  headingBlock,
  codeBlock,
  calloutBlock,
  imageBlock,
  listBlock,
]);
export const blocksSchema = z.array(blockSchema);

export type Block = z.infer<typeof blockSchema>;
export type BlockType = Block['type'];
export type CalloutKind = (typeof CALLOUT_KINDS)[number];
// One entry of the "on this page" list. `text` is plain text, not Markdown.
export type LessonHeading = { id: string; text: string; level: 2 | 3 | 4 };
