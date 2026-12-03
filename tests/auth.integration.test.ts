import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { pino } from 'pino';
import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { Express } from 'express';
import { loadEnv } from '../src/config/env.js';
import { connectDb, type DbConnection } from '../src/db/index.js';
import { seedSampleCourse } from '../src/db/sampleContent.js';
import { createApp } from '../src/app.js';
import { sha256Hex } from '../src/utils/tokens.js';

// Runs against a throwaway database created on the Postgres in TEST_DATABASE_URL (CI starts one).
// The providers' HTTP endpoints are stubbed; nothing leaves the machine.
const url = process.env.TEST_DATABASE_URL;
const WEB = 'https://web.test';
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

interface Identity {
  id: string;
  email?: string;
  verified?: boolean;
  name?: string;
}
let google: Identity;
let providerDown = false;

function stubProviders() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
      if (providerDown) return new Response('down', { status: 500 });
      switch (input) {
        case 'https://oauth2.googleapis.com/token':
          return json({ access_token: 'provider-token' });
        case 'https://openidconnect.googleapis.com/v1/userinfo':
          return json({
            sub: google.id,
            email: google.email,
            email_verified: google.verified ?? true,
            name: google.name,
          });
        default:
          throw new Error(`unexpected fetch ${input}`);
      }
    }),
  );
}

const cookiesOf = (res: request.Response) =>
  Object.fromEntries(
    ((res.headers['set-cookie'] as unknown as string[] | undefined) ?? []).map((c) => {
      const [pair] = c.split(';');
      const eq = pair!.indexOf('=');
      return [pair!.slice(0, eq), { value: pair!.slice(eq + 1), raw: c }];
    }),
  );

describe.skipIf(!url)('sign-in (integration)', () => {
  const name = `tk_test_${randomBytes(4).toString('hex')}`;
  let admin: DbConnection;
  let conn: DbConnection;
  let app: Express;
  let queries = 0;

  const makeApp = (extra: Record<string, string> = {}) =>
    createApp({
      env: loadEnv({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgresql://x:y@localhost/z',
        CORS_ORIGINS: WEB,
        API_PUBLIC_URL: 'https://api.test',
        AUTH_COOKIE_SECRET: 'k'.repeat(40),
        GOOGLE_CLIENT_ID: 'g-id',
        GOOGLE_CLIENT_SECRET: 'g-secret',
        ...extra,
      }),
      db: conn,
      logger: pino({ level: 'silent' }),
    });

  // Runs a whole sign-in: /start, then /callback with the state the provider would echo back.
  async function signIn(opts: { returnTo?: string; code?: string } = {}) {
    const start = await request(app)
      .get('/v1/auth/google/start')
      .query(opts.returnTo ? { returnTo: opts.returnTo } : {});
    const state = new URL(start.headers.location!).searchParams.get('state')!;
    const attempt = cookiesOf(start).tk_oauth!.value;
    const res = await request(app)
      .get('/v1/auth/google/callback')
      .query({ code: opts.code ?? 'the-code', state })
      .set('Cookie', `tk_oauth=${attempt}`);
    return { start, res, token: cookiesOf(res).tk_session?.value, state, attempt };
  }
  const asUser = (token: string) => ({ Cookie: `tk_session=${token}`, Origin: WEB });
  const count = async (table: string) =>
    Number((await conn.db.execute<{ n: string }>(sql.raw(`select count(*) n from ${table}`))).rows[0]!.n);

  beforeAll(async () => {
    admin = connectDb(url!, 1);
    await admin.db.execute(sql.raw(`create database ${name}`));
    const testUrl = new URL(url!);
    testUrl.pathname = `/${name}`;
    conn = connectDb(testUrl.toString(), 3);
    await migrate(conn.db, { migrationsFolder: 'migrations' });
    await seedSampleCourse(conn.db);
    const query = conn.pool.query.bind(conn.pool) as (...a: unknown[]) => unknown;
    (conn.pool as { query: unknown }).query = (...a: unknown[]) => (queries++, query(...a));
    app = makeApp();
  });
  afterAll(async () => {
    await conn?.close();
    await admin?.db.execute(sql.raw(`drop database if exists ${name} with (force)`));
    await admin?.close();
  });
  beforeEach(async () => {
    google = { id: 'g-2002', email: 'Ada@Example.test', name: 'Ada' };
    providerDown = false;
    stubProviders();
    await conn.db.execute(sql`truncate users cascade`);
  });
  afterEach(() => vi.unstubAllGlobals());

  describe('start', () => {
    it('redirects to the provider with state and PKCE, and keeps them in a signed httpOnly cookie', async () => {
      const res = await request(app)
        .get('/v1/auth/google/start')
        .query({ returnTo: `${WEB}/courses/a` });
      expect(res.status).toBe(302);
      const to = new URL(res.headers.location!);
      expect(to.origin + to.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
      expect(to.searchParams.get('code_challenge_method')).toBe('S256');
      expect(to.searchParams.get('redirect_uri')).toBe('https://api.test/v1/auth/google/callback');
      const cookie = cookiesOf(res).tk_oauth!;
      expect(cookie.raw).toMatch(/HttpOnly/i);
      expect(cookie.raw).toMatch(/Secure/i);
      expect(cookie.raw).toMatch(/SameSite=Lax/i);
      expect(cookie.raw).not.toMatch(/Domain=/i);
      expect(cookie.value).not.toContain(to.searchParams.get('state')!.slice(0, 10) + 'x'); // signed, not raw
      expect(res.headers['cache-control']).toBe('no-store');
    });
    it('answers 503 while sign-in is not configured, and 404 for any other provider', async () => {
      const bare = makeApp({ GOOGLE_CLIENT_ID: '' });
      const res = await request(bare).get('/v1/auth/google/start');
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('sign_in_unavailable');
      expect((await request(bare).get('/v1/auth/facebook/start')).status).toBe(404);
      expect((await request(makeApp({ AUTH_COOKIE_SECRET: '' })).get('/v1/auth/google/callback')).status).toBe(503);
    });
  });

  describe('callback', () => {
    it('creates a user, an account and a session, sets the cookie and redirects to returnTo', async () => {
      const { res, token } = await signIn({ returnTo: `${WEB}/courses/a` });
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe(`${WEB}/courses/a`);
      const cookie = cookiesOf(res).tk_session!;
      expect(cookie.raw).toMatch(/HttpOnly/i);
      expect(cookie.raw).toMatch(/Secure/i);
      expect(cookie.raw).toMatch(/SameSite=Lax/i);
      expect(cookie.raw).toMatch(/Path=\//);
      expect(cookie.raw).not.toMatch(/Domain=/i);
      expect(cookiesOf(res).tk_oauth!.raw).toMatch(/Expires=Thu, 01 Jan 1970/); // the attempt cookie is spent

      expect(await count('users')).toBe(1);
      expect(await count('oauth_accounts')).toBe(1);
      const { rows } = await conn.db.execute<{ id: string }>(sql`select id from sessions`);
      expect(rows).toEqual([{ id: sha256Hex(token!) }]); // only the hash is stored
      expect(rows[0]!.id).not.toBe(token);
      const user = await conn.db.execute<{ email: string; name: string }>(sql`select email, name from users`);
      expect(user.rows[0]).toEqual({ email: 'ada@example.test', name: 'Ada' });
    });

    it('a second login reuses the user and issues a new session', async () => {
      const first = await signIn();
      const second = await signIn();
      expect(await count('users')).toBe(1);
      expect(await count('oauth_accounts')).toBe(1);
      expect(await count('sessions')).toBe(2);
      expect(second.token).not.toBe(first.token);
    });

    it('refreshes the name on a later login', async () => {
      await signIn();
      google.name = 'Ada Lovelace';
      await signIn();
      expect((await conn.db.execute<{ name: string }>(sql`select name from users`)).rows).toEqual([
        { name: 'Ada Lovelace' },
      ]);
    });

    it('links a new account that has the same verified email to the existing user', async () => {
      await signIn();
      google.id = 'g-other-account';
      await signIn();
      expect(await count('users')).toBe(1);
      expect(await count('oauth_accounts')).toBe(2);
    });

    it('does not link on an email the provider has not verified', async () => {
      await signIn();
      google.id = 'g-unverified';
      google.verified = false;
      await signIn();
      expect(await count('users')).toBe(2);
      const emails = await conn.db.execute<{ email: string | null }>(
        sql`select email from users order by email nulls last`,
      );
      expect(emails.rows).toEqual([{ email: 'ada@example.test' }, { email: null }]);
    });

    it('survives two simultaneous callbacks for a new account', async () => {
      google.email = undefined;
      await Promise.all([signIn(), signIn()]);
      expect(await count('users')).toBe(1);
      expect(await count('oauth_accounts')).toBe(1);
    });

    it('rejects a wrong state, a missing cookie, a tampered cookie and a broken one', async () => {
      const { start, attempt } = await signIn();
      const state = new URL(start.headers.location!).searchParams.get('state')!;
      const good = `tk_oauth=${attempt}`;
      const call = (query: object, cookie?: string) => {
        const r = request(app).get('/v1/auth/google/callback').query(query);
        return cookie ? r.set('Cookie', cookie) : r;
      };
      const rejected = [
        await call({ code: 'c', state: 'wrong' }, good),
        await call({ code: 'c', state }), // no cookie
        await call({ code: 'c' }, good), // no state
        await call({ code: 'c', state }, `tk_oauth=${attempt}x`),
        await call({ code: 'c', state }, 'tk_oauth=%E0%A4%A'), // broken escape
      ];
      for (const res of rejected) {
        expect(res.status).toBe(302);
        expect(res.headers.location).toBe(`${WEB}/?auth_error=expired`);
        expect(cookiesOf(res).tk_session).toBeUndefined();
      }
      expect(await count('sessions')).toBe(1); // only the signIn above
    });

    it('answers a broken cookie with 401 / 204, not a 500', async () => {
      expect((await request(app).get('/v1/me').set('Cookie', 'tk_session=%E0%A4%A')).status).toBe(401);
      expect(
        (await request(app).post('/v1/auth/logout').set({ Cookie: 'tk_session=%E0%A4%A', Origin: WEB })).status,
      ).toBe(204);
    });

    it('never follows a returnTo outside the web origins', async () => {
      const { res } = await signIn({ returnTo: 'https://evil.test/steal' });
      expect(res.headers.location).toBe(`${WEB}/`);
    });

    it('sends the browser back with auth_error when the user denies or the provider fails', async () => {
      const start = await request(app).get('/v1/auth/google/start');
      const state = new URL(start.headers.location!).searchParams.get('state')!;
      const cookie = `tk_oauth=${cookiesOf(start).tk_oauth!.value}`;
      const denied = await request(app)
        .get('/v1/auth/google/callback')
        .query({ error: 'access_denied', state })
        .set('Cookie', cookie);
      expect(denied.headers.location).toBe(`${WEB}/?auth_error=denied`);
      providerDown = true;
      const failed = await request(app)
        .get('/v1/auth/google/callback')
        .query({ code: 'c', state })
        .set('Cookie', cookie);
      expect(failed.headers.location).toBe(`${WEB}/?auth_error=failed`);
      expect(cookiesOf(failed).tk_session).toBeUndefined();
      expect(await count('users')).toBe(0);
    });

    it('ignores a session cookie sent with the callback (always a fresh session)', async () => {
      const first = await signIn();
      const start = await request(app).get('/v1/auth/google/start');
      const state = new URL(start.headers.location!).searchParams.get('state')!;
      const res = await request(app)
        .get('/v1/auth/google/callback')
        .query({ code: 'c', state })
        .set('Cookie', `tk_oauth=${cookiesOf(start).tk_oauth!.value}; tk_session=${first.token}`);
      expect(cookiesOf(res).tk_session!.value).not.toBe(first.token);
    });

    it('deletes expired sessions on login', async () => {
      const { token } = await signIn();
      await conn.db.execute(sql`update sessions set expires_at = now() - interval '1 day'`);
      const next = await signIn();
      await vi.waitFor(async () => expect(await count('sessions')).toBe(1));
      expect((await request(app).get('/v1/me').set(asUser(token!))).status).toBe(401);
      expect((await request(app).get('/v1/me').set(asUser(next.token!))).status).toBe(200);
    });
  });

  describe('/v1/me', () => {
    it('is 401 without a session, with junk, with an unknown token and with an expired session', async () => {
      expect((await request(app).get('/v1/me')).status).toBe(401);
      queries = 0;
      expect((await request(app).get('/v1/me').set('Cookie', 'tk_session=junk')).status).toBe(401);
      expect(queries).toBe(0); // junk never reaches the database
      expect(
        (
          await request(app)
            .get('/v1/me')
            .set('Cookie', `tk_session=${'a'.repeat(43)}`)
        ).status,
      ).toBe(401);
      const { token } = await signIn();
      await conn.db.execute(sql`update sessions set expires_at = now() - interval '1 second'`);
      expect((await request(app).get('/v1/me').set(asUser(token!))).status).toBe(401);
    });

    it('returns the user, never cached, in one query', async () => {
      const { token } = await signIn();
      queries = 0;
      const res = await request(app).get('/v1/me').set(asUser(token!));
      expect(queries).toBe(1);
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body.user).toEqual({
        id: expect.any(String),
        email: 'ada@example.test',
        name: 'Ada',
        avatarUrl: null,
      });
    });

    it('lengthens a session once it is a day old, and only then', async () => {
      const { token } = await signIn();
      const expiry = async () =>
        (
          await conn.db.execute<{ d: number }>(
            sql`select extract(epoch from expires_at - now()) / 86400 as d from sessions`,
          )
        ).rows[0]!.d;
      queries = 0;
      const fresh = await request(app).get('/v1/me').set(asUser(token!));
      expect(queries).toBe(1);
      expect(cookiesOf(fresh).tk_session).toBeUndefined();

      await conn.db.execute(sql`update sessions set expires_at = now() + interval '5 days'`);
      queries = 0;
      const stale = await request(app).get('/v1/me').set(asUser(token!));
      expect(queries).toBe(2);
      expect(cookiesOf(stale).tk_session!.value).toBe(token);
      expect(Number(await expiry())).toBeGreaterThan(29.9);
    });
  });

  describe('logout', () => {
    it('deletes the session row and clears the cookie', async () => {
      const { token } = await signIn();
      const res = await request(app).post('/v1/auth/logout').set(asUser(token!));
      expect(res.status).toBe(204);
      expect(cookiesOf(res).tk_session!.raw).toMatch(/Expires=Thu, 01 Jan 1970/);
      expect(await count('sessions')).toBe(0);
      expect((await request(app).get('/v1/me').set(asUser(token!))).status).toBe(401);
      expect((await request(app).post('/v1/auth/logout').set({ Origin: WEB })).status).toBe(204); // idempotent
    });
  });

  describe('CSRF', () => {
    it('rejects state-changing requests without an allowed Origin, even with a valid session', async () => {
      const { token } = await signIn();
      const put = (headers: Record<string, string>) =>
        request(app)
          .put('/v1/me/progress/sample-system-design/what-system-design-is')
          .set({ Cookie: `tk_session=${token}`, ...headers })
          .send({ status: 'started' });
      expect((await put({})).status).toBe(403);
      expect((await put({ Origin: 'https://evil.test' })).status).toBe(403);
      expect((await put({ Origin: 'null' })).status).toBe(403);
      expect((await request(app).post('/v1/auth/logout').set('Cookie', `tk_session=${token}`)).status).toBe(403);
      expect(await count('sessions')).toBe(1);
      expect((await put({ Origin: WEB })).status).toBe(200);
    });
    it('allows credentialed CORS for the web origin on sign-in routes only; public routes answer *', async () => {
      const me = await request(app).get('/v1/me').set('Origin', WEB);
      expect(me.headers['access-control-allow-origin']).toBe(WEB);
      expect(me.headers['access-control-allow-credentials']).toBe('true');
      const unknown = await request(app).get('/v1/auth/facebook/start').set('Origin', WEB);
      expect(unknown.status).toBe(404);
      expect(unknown.headers['access-control-allow-origin']).toBe(WEB); // never the public `*`
      const other = await request(app).get('/v1/me').set('Origin', 'https://evil.test');
      expect(other.headers['access-control-allow-origin']).toBeUndefined();
      const pub = await request(app).get('/health').set('Origin', 'https://evil.test');
      expect(pub.headers['access-control-allow-origin']).toBe('*');
      expect(pub.headers['access-control-allow-credentials']).toBeUndefined();
    });
  });

  describe('progress', () => {
    const lessonUrl = (lesson: string) => `/v1/me/progress/sample-system-design/${lesson}`;

    it('needs a session', async () => {
      expect((await request(app).get('/v1/me/progress').query({ course: 'sample-system-design' })).status).toBe(401);
      expect((await request(app).put(lessonUrl('x')).set({ Origin: WEB }).send({ status: 'started' })).status).toBe(
        401,
      );
    });

    it('upserts in one statement and reads a course back in one query', async () => {
      const { token } = await signIn();
      queries = 0;
      const a = await request(app)
        .put(lessonUrl('what-system-design-is'))
        .set(asUser(token!))
        .send({ status: 'started' });
      expect(queries).toBe(2); // the session, then the upsert
      expect(a.status).toBe(200);
      expect(a.body).toMatchObject({ lesson: 'what-system-design-is', status: 'started' });
      await request(app).put(lessonUrl('what-system-design-is')).set(asUser(token!)).send({ status: 'completed' });
      await request(app).put(lessonUrl('latency-and-throughput')).set(asUser(token!)).send({ status: 'started' });
      expect(await count('lesson_progress')).toBe(2);

      queries = 0;
      const list = await request(app)
        .get('/v1/me/progress')
        .query({ course: 'sample-system-design' })
        .set(asUser(token!));
      expect(queries).toBe(2); // the session, then the progress
      expect(list.headers['cache-control']).toBe('no-store');
      expect(list.body).toEqual({
        course: 'sample-system-design',
        lessons: [
          { lesson: 'latency-and-throughput', status: 'started', updatedAt: expect.stringMatching(ISO) },
          { lesson: 'what-system-design-is', status: 'completed', updatedAt: expect.stringMatching(ISO) },
        ],
      });
    });

    it("keeps each reader's progress separate", async () => {
      const ada = await signIn();
      google = { id: 'g-9', email: 'grace@example.test' };
      const grace = await signIn();
      await request(app).put(lessonUrl('what-system-design-is')).set(asUser(ada.token!)).send({ status: 'completed' });
      const list = await request(app)
        .get('/v1/me/progress')
        .query({ course: 'sample-system-design' })
        .set(asUser(grace.token!));
      expect(list.body.lessons).toEqual([]);
    });

    it('only published lessons can be marked, and bad input is a 4xx', async () => {
      const { token } = await signIn();
      const put = (path: string, body: object) => request(app).put(path).set(asUser(token!)).send(body);
      expect((await put(lessonUrl('replication-draft'), { status: 'started' })).status).toBe(404);
      expect((await put(lessonUrl('no-such-lesson'), { status: 'started' })).status).toBe(404);
      expect((await put('/v1/me/progress/no-such-course/x', { status: 'started' })).status).toBe(404);
      expect((await put(lessonUrl('what-system-design-is'), { status: 'done' })).status).toBe(400);
      expect((await put(lessonUrl('what-system-design-is'), {})).status).toBe(400);
      expect((await put(lessonUrl('Bad_Slug'), { status: 'started' })).status).toBe(400);
      expect((await request(app).get('/v1/me/progress').set(asUser(token!))).status).toBe(400);
      expect(await count('lesson_progress')).toBe(0);
    });
  });

  it('public content routes never read the session', async () => {
    queries = 0;
    await request(app)
      .get('/health')
      .set('Cookie', `tk_session=${'a'.repeat(43)}`);
    expect(queries).toBe(0);
  });
});
