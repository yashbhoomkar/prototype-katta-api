import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { testApp } from './helpers.js';

describe('GET /health', () => {
  it('answers ok with the version, without touching the database', async () => {
    const res = await request(testApp({ dbUp: false, env: { APP_VERSION: 'abc123' } })).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', version: 'abc123' });
    expect(res.headers['x-request-id']).toBeTruthy();
  });
});

describe('GET /ready', () => {
  it('is 200 when the database answers', async () => {
    const res = await request(testApp({ dbUp: true })).get('/ready');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ready', checks: { database: true } });
  });
  it('is 503 when the database does not answer', async () => {
    const res = await request(testApp({ dbUp: false })).get('/ready');
    expect(res.status).toBe(503);
    expect(res.body.checks.database).toBe(false);
  });
});

describe('unknown routes and bad input', () => {
  it('404s with a JSON error', async () => {
    const res = await request(testApp()).get('/nope');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
  });
  it('400s on invalid JSON instead of crashing', async () => {
    const res = await request(testApp()).post('/health').set('Content-Type', 'application/json').send('{bad');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('bad_json');
  });
  it('413s on a body over the limit instead of a 500', async () => {
    const big = JSON.stringify({ text: 'x'.repeat(150_000) });
    const res = await request(testApp()).post('/health').set('Content-Type', 'application/json').send(big);
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('bad_request');
  });
  it('sends security headers and hides the framework', async () => {
    const res = await request(testApp()).get('/health');
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });
});
