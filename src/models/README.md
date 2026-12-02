# models

One file per resource, as in the Net Ninja layout, using Drizzle instead of Mongoose:
`lessonModel.ts` holds the `lessons` table definition and the functions that query it
(`findLessonBySlug(db, slug)`, ...). Controllers call these; they never write SQL themselves.

After adding or changing a table, run `npm run db:generate` and commit the new file in `migrations/`.
