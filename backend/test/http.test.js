import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { sendJson, createEtagSender, JSON_CSP } from '../src/utils/response.js';
import { corsHeaders } from '../src/middleware/cors.js';
import { tokenOf, serializeCookie, readJsonBody, ipReader } from '../src/utils/request.js';
import { makeLimiter } from '../src/middleware/rate-limit.js';
import { loadServerConfig } from '../src/config/index.js';

function mockRes() {
  return {
    status: 0,
    headers: {},
    body: undefined,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = body; },
  };
}

test('http/response: sendJson sets security headers and omits body on HEAD', () => {
  const res = mockRes();
  sendJson({ method: 'GET' }, res, 200, { ok: true }, { 'X-Extra': '1' });
  assert.equal(res.status, 200);
  assert.equal(res.headers['Content-Security-Policy'], JSON_CSP);
  assert.equal(res.headers['X-Extra'], '1');
  assert.equal(res.body, '{"ok":true}');

  const headRes = mockRes();
  sendJson({ method: 'HEAD' }, headRes, 200, { ok: true });
  assert.equal(headRes.body, undefined);
});

test('http/response: createEtagSender caches ETag and answers 304 on match', () => {
  const send = createEtagSender({ 'Cache-Control': 'public, max-age=60' });
  const payload = { hello: 'world' };
  const r1 = mockRes();
  send({ method: 'GET', headers: {} }, r1, payload);
  assert.equal(r1.status, 200);
  assert.ok(r1.headers.ETag);

  const r2 = mockRes();
  send({ method: 'GET', headers: { 'if-none-match': r1.headers.ETag } }, r2, payload);
  assert.equal(r2.status, 304);
  assert.equal(r2.body, undefined);
});

test('http/cors: corsHeaders enforces allowlist and supports optional wildcard fallback', () => {
  const allowed = new Set(['https://tech.katta.cc']);
  assert.deepEqual(
    corsHeaders({ headers: { origin: 'https://tech.katta.cc' } }, allowed),
    { 'Access-Control-Allow-Origin': 'https://tech.katta.cc', 'Access-Control-Allow-Credentials': 'true', Vary: 'Origin' },
  );
  assert.deepEqual(corsHeaders({ headers: { origin: 'https://evil.example' } }, allowed), {});
  assert.deepEqual(
    corsHeaders({ headers: { origin: 'https://evil.example' } }, allowed, { fallbackWildcard: true }),
    { 'Access-Control-Allow-Origin': '*' },
  );
});

test('http/request: cookies, ipReader, and readJsonBody', async () => {
  assert.equal(tokenOf({ headers: { cookie: 'a=1; tk_session=abc=def; b=2' } }), 'abc=def');
  assert.equal(serializeCookie('tok', 60, { secure: false }), 'tk_session=tok; Path=/; HttpOnly; SameSite=Lax; Max-Age=60');
  assert.equal(ipReader('x-real-ip,cf-connecting-ip')({ headers: { 'cf-connecting-ip': '1.2.3.4' }, socket: {} }), '1.2.3.4');

  const req = new EventEmitter();
  req.headers = {};
  const p = readJsonBody(req, 100);
  req.emit('data', Buffer.from('{"a":1}'));
  req.emit('end');
  assert.deepEqual(await p, { a: 1 });

  const big = new EventEmitter();
  big.headers = { 'content-length': '200' };
  const bp = readJsonBody(big, 100);
  big.emit('data', Buffer.alloc(200));
  big.emit('end');
  await assert.rejects(bp, (e) => e.code === 'too_large');
});

test('http/rate-limit: makeLimiter enforces window and resets after expiry', () => {
  let t = 1000;
  const limit = makeLimiter({ now: () => t });
  assert.equal(limit('k', 2, 500), false);
  assert.equal(limit('k', 2, 500), false);
  assert.equal(limit('k', 2, 500), true);
  t += 600;
  assert.equal(limit('k', 2, 500), false);
});

test('config: loadServerConfig validates PORT and applies defaults', () => {
  assert.throws(() => loadServerConfig({ PORT: '99999' }, '/app/backend'), /PORT/);
  const cfg = loadServerConfig({ PORT: '8080', HOST: '0.0.0.0' }, '/app/backend');
  assert.equal(cfg.port, 8080);
  assert.equal(cfg.host, '0.0.0.0');
});
