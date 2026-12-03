import { eq, sql } from 'drizzle-orm';
import { check, index, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import type { Database } from '../db/index.js';

// A reader. No password: people sign in with Google.
export const users = pgTable(
  'users',
  {
    id: uuid().primaryKey().defaultRandom(),
    // Lowercased, and only ever an email the provider says is verified. Unique, so one verified
    // address is one user, even if another provider is added later.
    email: text().unique(),
    name: text(),
    avatarUrl: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('users_email_lowercase', sql`${t.email} = lower(${t.email})`)],
).enableRLS();

// One row per provider account that may sign in as a user.
export const oauthAccounts = pgTable(
  'oauth_accounts',
  {
    provider: text().notNull(), // 'google'; text, so adding a provider needs no migration
    providerUserId: text().notNull(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.provider, t.providerUserId] }), index('oauth_accounts_user').on(t.userId)],
).enableRLS();

export type User = typeof users.$inferSelect;
// What the API shows about a user.
export type PublicUser = Pick<User, 'id' | 'email' | 'name' | 'avatarUrl'>;
export const publicUserColumns = {
  id: users.id,
  email: users.email,
  name: users.name,
  avatarUrl: users.avatarUrl,
};

// What a provider told us, after we checked it. `email` is set only when the provider says it is verified.
export interface ProviderProfile {
  providerUserId: string;
  email: string | null;
  name: string | null;
  avatarUrl: string | null;
}

// Finds or creates the user for a provider account and returns their id.
//  - a known provider account signs in as its user;
//  - otherwise a verified email that already belongs to a user links to that user;
//  - otherwise a new user is created.
// Runs in one transaction. The advisory lock serialises two logins of the same provider account
// (a double-clicked callback) so they cannot both create a user.
export async function signInWithProvider(db: Database, provider: string, profile: ProviderProfile) {
  const email = profile.email?.toLowerCase() ?? null;
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`${provider}:${profile.providerUserId}`}, 0))`,
    );

    const [known] = await tx
      .update(users)
      .set({
        lastSeenAt: sql`now()`,
        name: sql`coalesce(${profile.name}::text, ${users.name})`,
        avatarUrl: sql`coalesce(${profile.avatarUrl}::text, ${users.avatarUrl})`,
      })
      .from(oauthAccounts)
      .where(
        sql`${oauthAccounts.userId} = ${users.id} and ${oauthAccounts.provider} = ${provider} and ${oauthAccounts.providerUserId} = ${profile.providerUserId}`,
      )
      .returning({ id: users.id });
    if (known) return known.id;

    // Fill name and avatar only where the user has none, so linking never overwrites a profile.
    const [user] = await tx
      .insert(users)
      .values({ email, name: profile.name, avatarUrl: profile.avatarUrl })
      .onConflictDoUpdate({
        target: users.email,
        set: {
          lastSeenAt: sql`now()`,
          name: sql`coalesce(${users.name}, excluded.name)`,
          avatarUrl: sql`coalesce(${users.avatarUrl}, excluded.avatar_url)`,
        },
      })
      .returning({ id: users.id });
    await tx.insert(oauthAccounts).values({ provider, providerUserId: profile.providerUserId, userId: user!.id });
    return user!.id;
  });
}

export async function findUserById(db: Database, id: string): Promise<PublicUser | undefined> {
  const [row] = await db.select(publicUserColumns).from(users).where(eq(users.id, id)).limit(1);
  return row;
}

// Deletes the user in one transaction: sessions, oauth_accounts and lesson_progress go with them
// through ON DELETE CASCADE. True when a user was deleted.
// Sessions are deleted first because touchSession locks a session row and then the user row; locking
// in the same order means a refresh and a delete in parallel wait for each other instead of deadlocking.
export async function deleteUser(db: Database, id: string) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`delete from sessions where user_id = ${id}`); // sessionModel imports this file
    const deleted = await tx.delete(users).where(eq(users.id, id)).returning({ id: users.id });
    return deleted.length > 0;
  });
}
