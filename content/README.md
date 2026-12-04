# Lesson sources

The text of every lesson, as Markdown, in the folder format the importer reads ([docs/content-import.md](../docs/content-import.md)). Postgres serves the lessons; this folder is where they are written and reviewed, in pull requests like code. After a merge, run **Import content** on `main` with `ref: main` and `path: content/foundations`. Leave `publish_at` empty: every lesson sets its own `published_at` in its front matter. A new lesson without one is imported as a draft and isn't served.

## Micro-lessons: one video, one article

Every lesson is one short video (2–3 minutes, filmed like a reel) that explains **one thing**. The lesson's text is the refined transcript of that video. So each lesson is written to be spoken:

- **One idea.** If a lesson needs "and also", it's two lessons.
- **About 200–330 words of prose**, plus the commands shown on screen. That's 1.5–2 minutes of speaking, and the rest of the video is the demo.
- **The same shape every time:**
  1. A hook: the real situation, in two or three sentences.
  2. The idea, in `##` sections with short paragraphs.
  3. One demo, with the commands and what they print.
  4. `## Try it`: commands the reader can run on their own machine or a test server.
  5. One `> [!TIP]` callout: the takeaway, in one or two sentences.
- **Front matter:** `title`, `summary`, `is_free` and `published_at` (the date it goes live; a future date schedules it).
- **Plain spoken sentences.** Short, active, no jargon without a one-line explanation. Read it aloud before committing.
- **Safe to try.** "Try it" commands must be harmless on a real server: work in `/tmp`, never fill a disk, never touch production data.

## Layout

```
content/foundations/course.yaml
content/foundations/01-shell/module.yaml
content/foundations/01-shell/01-what-a-shell-is.md
...
```

Each module is one topic, with 4–6 lessons. Lesson slugs come from the file names and must be unique across the whole course.
