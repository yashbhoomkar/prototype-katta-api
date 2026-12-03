import { describe, expect, it } from 'vitest';
import { blockSchema, blocksSchema, type Block } from '../src/content/blocks.js';
import { compileLesson, LessonFormatError, slugify } from '../src/content/markdown.js';

const one = (md: string): Block => {
  const { blocks } = compileLesson(md);
  expect(blocks).toHaveLength(1);
  return blocks[0]!;
};
const failure = (md: string): LessonFormatError => {
  try {
    compileLesson(md);
  } catch (e) {
    expect(e).toBeInstanceOf(LessonFormatError);
    return e as LessonFormatError;
  }
  throw new Error('expected compileLesson to throw');
};

const SAMPLE = [
  '# What a cache is',
  '',
  'A cache keeps a copy of data **close** to where it is used.',
  '',
  '## Why it helps',
  '',
  '- Fewer slow reads',
  '- Less load on the database',
  '',
  '> [!TIP]',
  '> Measure the hit rate before you add one.',
  '',
  '```python',
  'cache = {}',
  '```',
  '',
  '### Check yourself',
  '',
  'Say it back in your own words.',
  '',
  '## Choosing',
  '',
  '![Cache layers](https://example.com/layers.png)',
  '',
].join('\n');

describe('block types', () => {
  it('paragraph keeps inline Markdown', () => {
    expect(one('Use **bold**, *italic*, `code` and [a link](https://example.com).')).toEqual({
      type: 'paragraph',
      text: 'Use **bold**, *italic*, `code` and [a link](https://example.com).',
    });
  });

  it('heading has level, Markdown text and a slug id', () => {
    expect(one('### Reading `Cache-Control`')).toEqual({
      type: 'heading',
      level: 3,
      text: 'Reading `Cache-Control`',
      id: 'reading-cache-control',
    });
  });

  it('code keeps the body exactly and uses the first word of the info string as lang', () => {
    expect(one('```ts title="x.ts"\nconst a = 1;\n\n  return a;\n```')).toEqual({
      type: 'code',
      lang: 'ts',
      code: 'const a = 1;\n\n  return a;',
    });
    expect(one('```\nplain\n```')).toMatchObject({ lang: 'text' });
  });

  it.each(['note', 'tip', 'warning'] as const)('callout %s', (kind) => {
    expect(one(`> [!${kind.toUpperCase()}]\n> Mind the **gap**.\n> Second line.`)).toEqual({
      type: 'callout',
      kind,
      text: 'Mind the **gap**.\nSecond line.',
    });
  });

  it('image', () => {
    expect(one('![A diagram of a cache](/img/cache.png)')).toEqual({
      type: 'image',
      src: '/img/cache.png',
      alt: 'A diagram of a cache',
    });
  });

  it('unordered and ordered lists', () => {
    expect(one('- one\n- **two**\n- three')).toEqual({
      type: 'list',
      ordered: false,
      items: ['one', '**two**', 'three'],
    });
    expect(one('1. first\n2. second')).toEqual({ type: 'list', ordered: true, items: ['first', 'second'] });
  });

  it('every compiled block passes the block schema', () => {
    expect(blocksSchema.safeParse(compileLesson(SAMPLE).blocks).success).toBe(true);
  });

  it('the schema rejects bad shapes', () => {
    expect(blockSchema.safeParse({ type: 'heading', level: 5, text: 'x', id: 'x' }).success).toBe(false);
    expect(blockSchema.safeParse({ type: 'image', src: 'javascript:alert(1)', alt: 'x' }).success).toBe(false);
    expect(blockSchema.safeParse({ type: 'quiz' }).success).toBe(false);
  });
});

describe('a full lesson', () => {
  it('compiles blocks, headings and reading time in order', () => {
    const lesson = compileLesson(SAMPLE);
    expect(lesson.blocks.map((b) => b.type)).toEqual([
      'paragraph',
      'heading',
      'list',
      'callout',
      'code',
      'heading',
      'paragraph',
      'heading',
      'image',
    ]);
    expect(lesson.headings).toEqual([
      { id: 'why-it-helps', text: 'Why it helps', level: 2 },
      { id: 'check-yourself', text: 'Check yourself', level: 3 },
      { id: 'choosing', text: 'Choosing', level: 2 },
    ]);
    expect(lesson.readingMinutes).toBe(1);
  });

  it('is deterministic and handles CRLF', () => {
    expect(compileLesson(SAMPLE.replace(/\n/g, '\r\n'))).toEqual(compileLesson(SAMPLE));
  });

  it('an empty lesson has no blocks and one minute', () => {
    expect(compileLesson('')).toEqual({ blocks: [], headings: [], readingMinutes: 1 });
  });
});

describe('heading ids', () => {
  it('slugifies', () => {
    expect(slugify('Hello, World! (v2)')).toBe('hello-world-v2');
    expect(slugify('Q&A')).toBe('q-a');
    expect(slugify('दो शब्द')).toBe('दो-शब्द');
    expect(slugify('???')).toBe('section');
  });

  it('makes colliding ids unique, including against ids that already look suffixed', () => {
    const { headings } = compileLesson('## Setup\n\n## Setup\n\n## Setup 2\n\n## Setup\n\n### Setup');
    expect(headings.map((h) => h.id)).toEqual(['setup', 'setup-2', 'setup-2-2', 'setup-3', 'setup-4']);
  });

  it('headings list holds plain text; the block keeps Markdown', () => {
    const { blocks, headings } = compileLesson('## The `Vary` **header**');
    expect(headings[0]).toEqual({ id: 'the-vary-header', text: 'The Vary header', level: 2 });
    expect(blocks[0]).toMatchObject({ text: 'The `Vary` **header**' });
  });

  it('drops one leading # title but rejects other levels', () => {
    expect(compileLesson('# Title\n\n## One').headings).toHaveLength(1);
    expect(failure('Intro\n\n# Title').line).toBe(3);
    expect(failure('## a\n\n##### deep').message).toMatch(/line 3.*## to ####/);
  });
});

describe('raw HTML is rejected', () => {
  it('block HTML', () => expect(failure('Text\n\n<div class="x">hi</div>')).toMatchObject({ line: 3 }));
  it('inline HTML in a paragraph', () => expect(failure('one\n\nhello <b>there</b>').line).toBe(3));
  it('HTML comments', () => expect(failure('<!-- note -->').message).toMatch(/raw HTML/));
  it('HTML inside a list item, heading, callout', () => {
    expect(failure('- ok\n- <i>no</i>').message).toMatch(/raw HTML/);
    expect(failure('## <span>x</span>').message).toMatch(/raw HTML/);
    expect(failure('> [!NOTE]\n> <u>x</u>').message).toMatch(/raw HTML/);
  });
  it('HTML inside a code block or code span is just text', () => {
    expect(one('```html\n<div>fine</div>\n```')).toMatchObject({ code: '<div>fine</div>' });
    expect(one('Use `<div>` here.')).toMatchObject({ type: 'paragraph' });
  });
  it('javascript: links', () => expect(failure('[x](javascript:alert(1))').message).toMatch(/unsafe link/));
});

describe('other format rules', () => {
  it('a plain quote, table, hr and nested list are rejected with a line', () => {
    expect(failure('a\n\n> just a quote').message).toMatch(/line 3.*\[!NOTE\]/);
    expect(failure('| a | b |\n|---|---|\n| 1 | 2 |').message).toMatch(/tables/);
    expect(failure('a\n\n---\n\nb').line).toBe(3);
    expect(failure('- a\n  - b').message).toMatch(/nested/);
  });
  it('images need safe sources, alt text and their own line', () => {
    expect(failure('![x](javascript:alert(1))').message).toMatch(/image source/);
    expect(failure('![](/a.png)').message).toMatch(/alt text/);
    expect(failure('text ![x](/a.png) more').message).toMatch(/own line/);
  });
  it('an unknown callout kind', () => expect(failure('> [!DANGER]\n> x').message).toMatch(/\[!NOTE\]/));
});

describe('reading time', () => {
  const words = (n: number) => Array.from({ length: n }, () => 'word').join(' ');
  it('is at least one minute', () => expect(compileLesson(words(5)).readingMinutes).toBe(1));
  it('is about 230 words a minute', () => {
    expect(compileLesson(words(230)).readingMinutes).toBe(1);
    expect(compileLesson(words(460)).readingMinutes).toBe(2);
    expect(compileLesson(words(2300)).readingMinutes).toBe(10);
  });
  it('does not count code', () => {
    const code = `\`\`\`js\n${words(5000)}\n\`\`\``;
    expect(compileLesson(`${words(230)}\n\n${code}`).readingMinutes).toBe(1);
  });
  it('counts prose in lists, and callouts', () => {
    const list = Array.from({ length: 2 }, () => `- ${words(230)}`).join('\n');
    expect(compileLesson(list).readingMinutes).toBe(2);
    expect(compileLesson(`> [!NOTE]\n> ${words(460)}`).readingMinutes).toBe(2);
  });
});

describe('link, image and callout safety, tabs, empty items', () => {
  it('rejects raw HTML and bad links anywhere in a callout', () => {
    expect(failure('> [!NOTE]\n> <script>alert(1)</script>').message).toMatch(/raw HTML/);
    expect(failure('> [!NOTE]\n> - [x](javascript:alert(1))').message).toMatch(/one paragraph/);
    expect(failure('> [!NOTE]\n> hi\n>\n> ```sh\n> make\n> ```').message).toMatch(/one paragraph/);
    expect(failure('> [!NOTE]\n> a\n>\n> b').message).toMatch(/one paragraph/);
  });

  it('link targets: a scheme allowlist, and no entities that could hide one', () => {
    for (const href of [
      'javascript:alert(1)',
      'javascript&colon;alert(1)',
      '&#106;avascript:alert(1)',
      'JaVa&#9;script:x',
      'data:text/html,x',
    ]) {
      expect(failure(`[x](<${href}>)`).message).toMatch(/unsafe link/);
    }
    for (const href of [
      'https://a.com/x?y=1&z=2',
      'http://a.com',
      'mailto:a@b.com',
      '/courses/x',
      '#top',
      '../other',
      'other-lesson',
    ]) {
      expect(one(`[x](${href})`)).toMatchObject({ type: 'paragraph' });
    }
  });

  it('image sources are checked wherever the image sits', () => {
    expect(failure('[![a](//evil.com/p.png)](/next)').message).toMatch(/image source/);
    expect(failure('![a](/\\evil.com/p.png)').message).toMatch(/image source/);
    expect(failure('- ![a](//evil.com/p.png)').message).toMatch(/image source/);
  });

  it('keeps tabs inside code, reports later lines correctly, and refuses tabs elsewhere', () => {
    const md = '```go\nfunc main() {\n\tfmt.Println("hi")\n}\n```\n\ntext\n\n<div>x</div>';
    expect(one(md.split('\n\n')[0]!)).toMatchObject({ code: 'func main() {\n\tfmt.Println("hi")\n}' });
    expect(failure(md).line).toBe(9);

    expect(failure('a\n\n##\tTitle').message).toMatch(/line 3.*tabs are only allowed inside code/);
    expect(failure('-\titem').message).toMatch(/tabs/);
    expect(failure('a\tb').message).toMatch(/tabs/);
    expect(failure(`a ${String.fromCharCode(0xe000)} b`).message).toMatch(/U\+E000/);
  });

  it('an empty heading or list item is an error', () => {
    expect(failure('a\n\n##').line).toBe(3);
    expect(failure('- a\n-\n- c').message).toMatch(/list item/);
  });

  it('the dropped title is not counted in the reading time', () => {
    const words = (n: number) => Array.from({ length: n }, () => 'w').join(' ');
    expect(compileLesson(`# ${words(200)}\n\n${words(100)}`).readingMinutes).toBe(1);
    expect(compileLesson(`# ${words(200)}\n\n${words(240)}`).readingMinutes).toBe(1);
    expect(compileLesson(`${words(240)}\n\n## ${words(240)}`).readingMinutes).toBe(2);
  });
});

describe('lists, task lists and links', () => {
  it('loose and tight lists give the same items', () => {
    expect(one('- a\n\n- b\n\n- c')).toEqual(one('- a\n- b\n- c'));
  });
  it('task lists and lists that do not start at 1 are rejected clearly', () => {
    expect(failure('- [ ] todo').message).toMatch(/task lists/);
    expect(failure('3. a\n4. b').message).toMatch(/start at 1/);
  });
  it('protocol-relative links are rejected', () => {
    expect(failure('[x](//evil.com/p)').message).toMatch(/unsafe link/);
    expect(failure('[x](</\\evil.com>)').message).toMatch(/unsafe link/);
  });
});

describe('definitions, alt text and callout counting', () => {
  it('link reference definitions and footnotes are rejected, not dropped', () => {
    expect(failure('See [docs][d].\n\n[d]: https://example.com').line).toBe(3);
    expect(failure('Text[^1]\n\n[^1]: note').message).toMatch(/not supported/);
  });
  it('alt text cannot carry markup', () => {
    expect(failure('![<b>x</b>](/a.png)').message).toMatch(/alt text/);
    expect(failure('- ![a<b](/a.png)').message).toMatch(/alt text/);
  });
  it('callout reading time counts words the way paragraphs do', () => {
    const w = Array.from({ length: 230 }, () => 'w').join(' ');
    expect(compileLesson(`> [!TIP]\n> [${w}](https://a.example/very/long/url)`).readingMinutes).toBe(1);
    expect(compileLesson(`> [!TIP]\n> **${w}** ${w}`).readingMinutes).toBe(2);
  });
  it('a callout with text on the marker line explains what to do', () => {
    expect(failure('> [!NOTE] same line').message).toMatch(/line after the marker/);
  });
});

describe('fence info, NUL, blank text and entities', () => {
  it('a tab in a fence info string does not leak into lang', () => {
    expect(one('```go\ttitle="x.go"\nx := 1\n```')).toMatchObject({ lang: 'go' });
  });
  it('quiz and tradeoff fences are an error for now, so drafts cannot carry them', () => {
    expect(failure('Intro.\n\n```quiz\nquestion: Q\n```').message).toBe('line 3: quiz blocks are not supported yet');
    expect(failure('```tradeoff title="x"\nprompt: P\n```').message).toMatch(/tradeoff blocks are not supported yet/);
  });
  it('a lookalike fence like quiz-x is plain code, tabs and all', () => {
    expect(one('```quiz-x\n\ta\n```')).toMatchObject({ type: 'code', lang: 'quiz-x', code: '\ta' });
  });
  it('NUL is a LessonFormatError with a line', () => {
    expect(failure('a\n\nb\u0000c').line).toBe(3);
  });
  it('entities are decoded in heading ids and the headings list', () => {
    const { headings } = compileLesson('## A &amp; B\n\n## A & B');
    expect(headings).toEqual([
      { id: 'a-b', text: 'A & B', level: 2 },
      { id: 'a-b-2', text: 'A & B', level: 2 },
    ]);
  });
});

describe('fences, code spans and relative links', () => {
  it('unclosed fences and indented code are errors', () => {
    expect(failure('a\n\n```js\nlet x;\n\n## Lost heading').message).toMatch(/not closed/);
    expect(failure('a\n\n    indented').message).toMatch(/indented code/);
    expect(one('~~~sh\nls\n~~~')).toMatchObject({ lang: 'sh', code: 'ls' });
  });
  it('code spans keep their entities in heading text', () => {
    expect(compileLesson('## Escaping `&amp;`').headings[0]!.text).toBe('Escaping &amp;');
  });
  it('nested images need alt text; anchors with entities are fine', () => {
    expect(failure('[![](/a.png)](/next)').message).toMatch(/alt text/);
    expect(one('[see](#q&amp;a)')).toMatchObject({ type: 'paragraph' });
  });
  it('relative links with a plain & are fine', () => {
    expect(one('[Q&A](q&a.html)')).toMatchObject({ type: 'paragraph' });
  });
});

describe('fence closing and image entities', () => {
  it('a fence may be followed directly by other content', () => {
    expect(compileLesson('```\na\n```\npara').blocks.map((b) => b.type)).toEqual(['code', 'paragraph']);
    expect(compileLesson('```\na\n```\n## H').blocks.map((b) => b.type)).toEqual(['code', 'heading']);
    expect(compileLesson('```\na\n```\n```\nb\n```').blocks).toHaveLength(2);
  });
  it('a fence is closed only by the same character, at least as long', () => {
    expect(failure('```js\ncode\n~~~').message).toMatch(/not closed/);
    expect(failure('````js\ncode\n```').message).toMatch(/not closed/);
    expect(one('````js\ncode\n```\n````')).toMatchObject({ code: 'code\n```' });
    expect(failure('```js\ncode').message).toMatch(/not closed/);
  });
  it('image sources cannot hide a character in an entity', () => {
    expect(failure('![a](/&#47;evil.com/x.png)').message).toMatch(/image source/);
    expect(one('![a](/img/a.png?x=1&y=2)')).toMatchObject({ type: 'image' });
  });
});
