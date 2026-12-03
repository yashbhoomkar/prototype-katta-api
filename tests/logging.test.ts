import { Writable } from 'node:stream';
import { expect, it } from 'vitest';
import { pino } from 'pino';
import request from 'supertest';
import { loadEnv } from '../src/config/env.js';
import { createApp } from '../src/app.js';

it('never logs cookies or the OAuth code and state', async () => {
  let out = '';
  const sink = new Writable({
    write(chunk, _enc, done) {
      out += chunk;
      done();
    },
  });
  const app = createApp({
    env: loadEnv({ DATABASE_URL: 'postgresql://a:b@h/d', NODE_ENV: 'test' }),
    db: {} as never,
    logger: pino({ level: 'info' }, sink),
  });
  await request(app)
    .get('/v1/auth/google/callback?code=SECRETCODE&state=SECRETSTATE')
    .set('Cookie', 'tk_session=SECRETCOOKIE');
  expect(out).toMatch(/callback/);
  expect(out).not.toMatch(/SECRET/);
  // Other routes keep their query string in the log.
  out = '';
  await request(app).get('/v1/me/progress?course=intro');
  expect(out).toMatch(/course=intro/);
});
