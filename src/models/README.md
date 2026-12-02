# models

One file per resource, as in the Net Ninja layout, using Drizzle instead of Mongoose:
`lessonModel.ts` holds the `lessons` table definition and the functions that query it
(`findPublishedLesson(db, course, lesson)`, ...). Columns are written in camelCase here and stored
in snake_case (`courseId` → `course_id`). Controllers call these; they never write SQL themselves.

After adding or changing a table, run `npm run db:generate` and commit the new file in `migrations/`.
