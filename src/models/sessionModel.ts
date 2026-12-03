import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import { index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import type { Database } from '../db/index.js';
import { publicUserColumns, users, type PublicUser } from './userModel.js';

export const SESSION_DAYS = 30;
// A session is lengthened at most once a day: only when under this many days are left.
const REFRESH_BELOW_DAYS = SESSION_DAYS - 1;
const CLEANUP_BATCH = 500;

// A signed-in browser. `id` is the SHA-256 of the random token in the cookie: the token itself is
// never stored, so a leaked database cannot be replayed as cookies.
export const sessions = pgTable(
  'sessions',
  {
    id: text().primaryKey(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    userAgent: text(),
  },
  (t) => [index('sessions_user').on(t.userId), index('sessions_expires').on(t.expiresAt)],
).enableRLS();

export async function createSession(db: Database, id: string, userId: string, userAgent: string | undefined) {
  await db.insert(sessions).values({
    id,
    userId,
    expiresAt: sql`now() + make_interval(days => ${SESSION_DAYS})`,
    userAgent: userAgent?.slice(0, 255) ?? null,
  });
}

export async function deleteSession(db: Database, id: string) {
  await db.delete(sessions).where(eq(sessions.id, id));
}

// One indexed query: the user of a live session, and whether it is due for lengthening.
export async function findSessionUser(
  db: Database,
  id: string,
): Promise<{ user: PublicUser; due: boolean } | undefined> {
  const [row] = await db
    .select({
      user: publicUserColumns,
      due: sql<boolean>`${sessions.expiresAt} < now() + make_interval(days => ${REFRESH_BELOW_DAYS})`,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.id, id), sql`${sessions.expiresAt} > now()`))
    .limit(1);
  return row;
}

// Sliding expiry, plus last_seen_at, in one statement.
export async function touchSession(db: Database, id: string) {
  await db.execute(sql`
    with s as (
      update ${sessions} set expires_at = now() + make_interval(days => ${SESSION_DAYS})
      where id = ${id} and expires_at > now() returning user_id
    )
    update ${users} set last_seen_at = now() where id in (select user_id from s)`);
}

// Deletes expired sessions, one batch at a time so it never holds a long lock. Called on login.
export async function deleteExpiredSessions(db: Database) {
  await db.delete(sessions).where(
    inArray(
      sessions.id,
      db
        .select({ id: sessions.id })
        .from(sessions)
        .where(lt(sessions.expiresAt, sql`now()`))
        .limit(CLEANUP_BATCH),
    ),
  );
}
