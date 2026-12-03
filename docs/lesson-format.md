# Lesson format

Lessons are written in Markdown. `compileLesson(md)` in `src/content/markdown.ts` turns the body into **blocks** (the shapes are in `src/content/blocks.ts`), a list of headings and a reading time. The content importer (issue #24) runs it once when a lesson is imported and stores the result in `lessons.body_blocks`, `lessons.headings` and `lessons.reading_minutes`. Nothing is compiled when a lesson is requested.

Inline text (bold, italic, `code`, links) stays Markdown inside each block; the website renders it.

## What you can write

| Markdown                                 | Block                                             |
| ---------------------------------------- | ------------------------------------------------- |
| A paragraph                              | `paragraph`                                       |
| `##`, `###`, `####`                      | `heading` (level 2 to 4, with an id)              |
| A fenced code block                      | `code` (`lang`, `code`); no language means `text` |
| `> [!NOTE]`, `> [!TIP]`, `> [!WARNING]`  | `callout`                                         |
| `![alt text](/path.png)` on its own line | `image`                                           |
| `- item` or `1. item`                    | `list`                                            |

Rules:

- **Title.** One `# Title` at the very start is allowed and dropped: the title is front matter. Any other `#`, and `#####` or deeper, is an error.
- **Heading ids** are the heading text lowercased, with runs of other characters turned into `-`. A repeated id gets `-2`, `-3`, and so on. The `headings` list holds plain text; a heading block keeps its Markdown.
- **No raw HTML**, anywhere. Write `` `List<string>` `` with backticks. Links must be `http(s):`, `mailto:` or relative (`/path`, `#anchor`); any other scheme is rejected.
- **Tabs** are allowed only inside code blocks. Elsewhere use spaces.
- **Links** are written inline, `[text](url)`. Reference definitions (`[d]: url`) and footnotes are not supported.
- **Images** need alt text (no `<`), must be a `/path` or an `http(s)` URL, and sit in a paragraph of their own.
- **Lists** hold one paragraph per item. Nested lists and task lists (`- [ ]`) are not supported, and a numbered list must start at 1.
- **Callouts** are the only use of `>`, and hold one paragraph of text. A plain quote is an error.
- Tables and horizontal rules are not supported yet.
- **Reading time** counts prose (paragraphs, headings, lists, callouts) at 230 words a minute, never code, minimum 1 minute.

## Not yet

Quiz and trade-off blocks come later. Until then a fence with the language `quiz` or `tradeoff` is an error (`quiz blocks are not supported yet`), so a draft cannot carry one by accident.

## Errors

A mistake throws `LessonFormatError`. Its `line` is a 1-based line of the Markdown passed in: the line where the offending block starts (the exact line for tabs), and its message starts with it: `line 14: raw HTML is not allowed (<div>); use Markdown`. The importer adds the file name.
