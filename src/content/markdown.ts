import { Lexer, type Token, type Tokens } from 'marked';
import {
  CALLOUT_KINDS,
  isSafeImageSrc,
  isSafeLinkHref,
  type Block,
  type CalloutKind,
  type LessonHeading,
} from './blocks.js';

// Lesson Markdown in, blocks out. Pure and synchronous: no database, no files. Run it when a
// lesson is imported and store the result; never per request. The syntax is in
// docs/lesson-format.md.

export class LessonFormatError extends Error {
  override readonly name = 'LessonFormatError';
  constructor(
    /** 1-based line in the Markdown passed to compileLesson. */
    readonly line: number,
    readonly detail: string,
  ) {
    super(`line ${line}: ${detail}`);
  }
}

export type CompiledLesson = { blocks: Block[]; headings: LessonHeading[]; readingMinutes: number };

const WORDS_PER_MINUTE = 230;
const ALERT = /^\[!(\w+)\][ \t]*(?:\n|$)/;
const ALERT_START = /^\[!\w+\]/;
const WORD = /\S+/g;
// marked turns every tab into four spaces, which would change code. Tabs are swapped for this
// private-use character while lexing (one character, so positions stay put) and swapped back.
const TAB = '\uE000';

export function compileLesson(md: string): CompiledLesson {
  let src = md.replace(/\r\n?/g, '\n');
  const nul = src.indexOf('\0');
  if (nul !== -1) throw new LessonFormatError(src.slice(0, nul).split('\n').length, 'the NUL character is not allowed');
  if (src.includes(TAB)) throw new LessonFormatError(1, 'the private-use character U+E000 is not allowed');
  if (src.includes('\t')) src = src.replaceAll('\t', TAB);
  const blocks: Block[] = [];
  const headings: LessonHeading[] = [];
  const usedIds = new Set<string>();
  let words = 0;
  let sawContent = false;

  // Line tracking: tokens come in source order, so one cursor moves forward through `src`.
  let cursor = 0;
  let line = 1;
  const advance = (to: number) => {
    for (let i = src.indexOf('\n', cursor); i !== -1 && i < to; i = src.indexOf('\n', i + 1)) line++;
    cursor = to;
  };

  // Plain text of inline tokens (links and emphasis unwrapped). Rejects raw HTML and
  // script-like links on the way, so each token is looked at once.
  const plain = (tokens: Token[] | undefined, at: number): string => {
    let out = '';
    for (const t of tokens ?? []) {
      switch (t.type) {
        case 'html':
          throw new LessonFormatError(
            at,
            `raw HTML is not allowed (${snippet(t.raw)}); use Markdown, or put code in backticks`,
          );
        case 'link': {
          const link = t as Tokens.Link;
          if (!isSafeLinkHref(link.href)) {
            throw new LessonFormatError(
              at,
              `unsafe link target: ${snippet(link.href)}; use http(s), mailto or a relative path`,
            );
          }
          out += plain(link.tokens, at);
          break;
        }
        case 'image': {
          const img = t as Tokens.Image;
          if (!isSafeImageSrc(img.href)) {
            throw new LessonFormatError(at, `image source must be a /path or an http(s) URL: ${snippet(img.href)}`);
          }
          if (!img.text.trim())
            throw new LessonFormatError(at, 'image needs alt text: ![describe the image](/path.png)');
          if (img.text.includes('<')) throw new LessonFormatError(at, 'image alt text cannot contain "<"');
          break;
        }
        default: {
          const inner = (t as { tokens?: Token[] }).tokens;
          const leaf = (t as { text?: string }).text ?? t.raw;
          out += inner ? plain(inner, at) : t.type === 'codespan' ? leaf : decodeEntities(leaf);
        }
      }
    }
    return out;
  };
  const prose = (tokens: Token[] | undefined, at: number) => {
    const s = plain(tokens, at);
    words += s.match(WORD)?.length ?? 0;
    return s;
  };

  const fail = (at: number, detail: string): never => {
    throw new LessonFormatError(at, detail);
  };

  const uniqueId = (title: string) => {
    const base = slugify(title);
    let id = base;
    for (let n = 2; usedIds.has(id); n++) id = `${base}-${n}`;
    usedIds.add(id);
    return id;
  };

  for (const token of Lexer.lex(src)) {
    if (token.type === 'space') continue;
    const at = src.indexOf(token.raw, cursor);
    advance(at === -1 ? cursor : at);
    const start = line;
    advance(cursor + token.raw.length);

    // Tabs are kept only inside code (a tab would otherwise be read as indentation).
    if (token.type !== 'code' && token.raw.includes(TAB)) {
      fail(start + lineOfTab(token.raw), 'tabs are only allowed inside code blocks; use spaces');
    }

    switch (token.type) {
      case 'def':
        fail(
          start,
          'link reference definitions and footnotes are not supported; write the link inline: [text](https://...)',
        );
        break;
      case 'heading': {
        const h = token as Tokens.Heading;
        if (h.depth === 1 && !sawContent) {
          plain(h.tokens, start); // the lesson title lives in the front matter: checked, not counted
          break;
        }
        const title = prose(h.tokens, start);
        if (!title.trim()) fail(start, 'heading has no text');
        if (h.depth < 2 || h.depth > 4) {
          fail(
            start,
            h.depth === 1
              ? 'only one top-level "# Title" is allowed, at the start; use ## for sections'
              : 'headings go from ## to ####',
          );
        }
        const level = h.depth as 2 | 3 | 4;
        const id = uniqueId(title);
        blocks.push({ type: 'heading', level, text: h.text, id });
        headings.push({ id, text: title, level });
        break;
      }
      case 'paragraph': {
        const p = token as Tokens.Paragraph;
        const only = p.tokens?.length === 1 ? p.tokens[0] : undefined;
        if (only?.type === 'image') {
          const img = only as Tokens.Image;
          const src = img.href;
          if (!isSafeImageSrc(src)) fail(start, `image source must be a /path or an http(s) URL: ${snippet(src)}`);
          if (!img.text.trim()) fail(start, 'image needs alt text: ![describe the image](/path.png)');
          if (img.text.includes('<')) fail(start, 'image alt text cannot contain "<"');
          blocks.push({ type: 'image', src, alt: img.text });
          break;
        }
        if (p.tokens?.some((t) => t.type === 'image')) fail(start, 'put each image on its own line');
        prose(p.tokens, start);
        blocks.push({ type: 'paragraph', text: p.text });
        break;
      }
      case 'list': {
        const l = token as Tokens.List;
        if (l.ordered && l.start !== 1) fail(start, 'numbered lists must start at 1');
        const items = l.items.map((item) => {
          if (item.task) return fail(start, 'task lists ("- [ ] item") are not supported');
          const inline = item.tokens.filter((t) => t.type !== 'space');
          const only = inline[0];
          if (inline.length !== 1 || (only!.type !== 'text' && only!.type !== 'paragraph')) {
            return fail(start, 'list items hold one paragraph of text; nested lists and code are not supported');
          }
          prose((only as Tokens.Text).tokens, start);
          if (!item.text.trim()) return fail(start, 'list item is empty');
          return item.text.trim();
        });
        blocks.push({ type: 'list', ordered: l.ordered, items });
        break;
      }
      case 'blockquote': {
        const q = token as Tokens.Blockquote;
        const kind = ALERT.exec(q.text)?.[1]?.toLowerCase();
        if (!kind && ALERT_START.test(q.text)) {
          fail(start, 'put the callout text on the line after the marker: "> [!NOTE]" then "> text"');
        }
        if (!kind || !isCalloutKind(kind)) {
          fail(start, 'a ">" quote must be a callout: start it with > [!NOTE], > [!TIP] or > [!WARNING]');
        }
        // A callout is one paragraph of inline Markdown, like every other text field.
        let paragraph: Tokens.Paragraph | undefined;
        for (const t of q.tokens) {
          if (t.type === 'space') continue;
          if (t.type === 'html') fail(start, `raw HTML is not allowed (${snippet(t.raw)}); use Markdown`);
          if (t.type !== 'paragraph' || paragraph)
            fail(start, 'a callout holds one paragraph of text; lists, code and extra paragraphs are not supported');
          paragraph = t as Tokens.Paragraph;
        }
        const body = paragraph!.text.replace(ALERT, '').trim();
        if (!body) fail(start, 'callout has no text');
        words += plain(paragraph!.tokens, start).replace(ALERT, '').match(WORD)?.length ?? 0;
        blocks.push({ type: 'callout', kind: kind as CalloutKind, text: body });
        break;
      }
      case 'code': {
        const c = token as Tokens.Code;
        const lang = fenceLang(c);
        if (c.codeBlockStyle === 'indented') fail(start, 'indented code is not supported; use a ``` fence');
        if (!isClosedFence(c.raw)) fail(start, 'code block is not closed: add the closing ``` fence');
        if (UNSUPPORTED_FENCES.has(lang)) fail(start, `${lang} blocks are not supported yet`);
        blocks.push({ type: 'code', lang, code: c.text.replaceAll(TAB, '\t') });
        break;
      }
      case 'html':
        fail(start, `raw HTML is not allowed (${snippet(token.raw)}); use Markdown`);
        break;
      case 'table':
        fail(start, 'tables are not supported yet');
        break;
      case 'hr':
        fail(start, 'horizontal rules are not supported; use a ## heading to start a new section');
        break;
      default:
        fail(start, `unsupported Markdown (${token.type})`);
    }
    if (token.type !== 'def') sawContent = true;
  }

  return { blocks, headings, readingMinutes: Math.max(1, Math.round(words / WORDS_PER_MINUTE)) };
}

// First word of the info string (a tab in it is the private marker, so it counts as a space).
const fenceLang = (c: Tokens.Code) =>
  (c.lang ?? '').replaceAll(TAB, ' ').trim().split(/\s+/, 1)[0]!.toLowerCase() || 'text';
// A fence closes with a run of the same character, at least as long as the opening one.
function isClosedFence(raw: string): boolean {
  const lines = raw.trimEnd().split('\n');
  const open = /^ {0,3}(`{3,}|~{3,})/.exec(lines[0]!)?.[1];
  const last = lines.at(-1)!.trim();
  return !!open && lines.length > 1 && last.length >= open.length && [...last].every((ch) => ch === open[0]);
}

// Practice blocks come later. Until then a fence like this is an error, so drafts cannot carry one.
const UNSUPPORTED_FENCES = new Set(['quiz', 'tradeoff']);

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decodeEntities = (s: string) =>
  s.includes('&')
    ? s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
        if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? m;
        const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
      })
    : s;
const lineOfTab = (raw: string) => raw.slice(0, raw.indexOf(TAB)).split('\n').length - 1;

const isCalloutKind = (k: string): k is CalloutKind => (CALLOUT_KINDS as readonly string[]).includes(k);

const snippet = (s: string) => {
  const one = s.trim().replace(/\s+/g, ' ');
  return one.length > 40 ? `${one.slice(0, 37)}...` : one;
};

// Lowercase, letters and digits of any script, single hyphens. Never empty.
export function slugify(title: string): string {
  const slug = title
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'section';
}
