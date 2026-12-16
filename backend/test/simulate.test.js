// tests: POST /v1/simulate (routes/simulate.js): the public run, its checks, its body cap and its per-IP limiter; no database is needed
const { test, after } = require('node:test')
const assert = require('node:assert')
const { serveApp } = require('./helpers')
const { createIpLimiter, ipKey, resetProxyWarning } = require('../middleware/rateLimit')
const { parseTrustProxy } = require('../config')
const { CANVAS_BODY_LIMIT } = require('../models/Workspace')

const servers = []
after(() => servers.forEach((s) => s.close()))
const serve = (options) => serveApp(servers, options)

// a small valid canvas using real component ids: a client at 1000 rps into a server of 4 instances
const canvas = () => ({
  v: 1,
  nodes: [{ id: 'c', component: 'client', pos: [0, 0, 0] }, { id: 's', component: 'server', pos: [4, 0, 0], props: { instances: 4 } }],
  groups: [],
  edges: [{ from: 'c', to: 's' }],
})
// a plain request: no cookie and no Origin on purpose, because a signed-out reader sends neither
const post = (url, body, headers = {}) => fetch(`${url}/v1/simulate`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) })

// Intent: the happy path returns the contract's four parts, with no sign-in, no Origin and no cookie, and is never cached
test('200 with nodes, edges, clients and issues; public and no-store', async () => {
  const url = await serve()
  const res = await post(url, { canvas: canvas() })
  assert.strictEqual(res.status, 200)
  assert.strictEqual(res.headers.get('cache-control'), 'no-store')
  assert.match(res.headers.get('content-type'), /application\/json/)
  const body = await res.json()
  assert.deepStrictEqual(Object.keys(body), ['nodes', 'edges', 'clients', 'issues'])
  // 1000 rps, 90 % reads, into 4 servers of 500 each way: 900 / 2000 + 100 / 2000 = 50 % busy, so 20 ms becomes 40 ms
  assert.deepStrictEqual(body.nodes.s, { read: 900, write: 100, capacity: 2000, utilisation: 0.5, instances: 4, status: 'ok', latencyMs: 40 })
  assert.deepStrictEqual(body.edges, [{ from: 'c', to: 's', rps: 1000 }])
  assert.deepStrictEqual(Object.keys(body.clients), ['c'])
  assert.ok(body.clients.c.readMs > 0)
  assert.deepStrictEqual(body.issues, [])
})

// Intent: a run refuses exactly what a save refuses, with the same path in the message, so the simulator can trust its input
test('400 names the path of the problem, for a bad canvas, a bad setting and a missing canvas', async () => {
  const url = await serve()
  const badProps = canvas()
  badProps.nodes[1].props = { instances: '2' }
  const a = await post(url, { canvas: badProps })
  assert.strictEqual(a.status, 400)
  assert.strictEqual(a.headers.get('cache-control'), 'no-store')
  assert.deepStrictEqual(await a.json(), { error: 'canvas.nodes[1].props.instances must be a whole number from 1 to 1000' })
  const unknown = canvas()
  unknown.nodes[0].component = 'quantum-database'
  assert.match((await (await post(url, { canvas: unknown })).json()).error, /^canvas\.nodes\[0\]\.component is not a known component/)
  const noCanvas = await post(url, {})
  assert.strictEqual(noCanvas.status, 400)
  assert.match((await noCanvas.json()).error, /^canvas must be an object/)
  assert.strictEqual((await post(url, { canvas: null })).status, 400)
  // no body at all, and a body that is not JSON
  assert.strictEqual((await fetch(`${url}/v1/simulate`, { method: 'POST' })).status, 400)
  assert.strictEqual((await post(url, '{ nope')).status, 400)
})

// Intent: a run can never cost more than a save: the canvas route's 64 KiB cap, not the default 100 KB, applies
test('413 above the canvas body limit, and a body under it is not refused for size', async () => {
  const url = await serve()
  // 70,000 bytes is over the cap but under the default 100 KB parser, so only the route's own limit can refuse it
  const big = await post(url, `{"canvas":${JSON.stringify(canvas())},"pad":"${'x'.repeat(70000)}"}`)
  assert.strictEqual(big.status, 413)
  assert.ok(70000 > CANVAS_BODY_LIMIT)
  const ok = await post(url, `{"canvas":${JSON.stringify(canvas())},"pad":"${'x'.repeat(60000)}"}`)
  assert.strictEqual(ok.status, 200)
})

// Intent: 60 runs a minute per IP, then 429 with a backoff hint, and the refusal is uncacheable too
test('the 61st run in a minute is 429 with Retry-After', async () => {
  const url = await serve()
  for (let i = 0; i < 60; i++) assert.strictEqual((await post(url, { canvas: canvas() })).status, 200, `run ${i + 1}`)
  const res = await post(url, { canvas: canvas() })
  assert.strictEqual(res.status, 429)
  assert.deepStrictEqual(await res.json(), { error: 'too_many_requests' })
  assert.strictEqual(res.headers.get('cache-control'), 'no-store')
  const wait = Number(res.headers.get('retry-after'))
  assert.ok(wait >= 1 && wait <= 60, `retry-after ${wait}`)
  // bad requests count too: the limiter runs before the body is read, so a flood of junk costs nothing to parse
  assert.strictEqual((await post(url, { canvas: null })).status, 429)
})

// Intent: the limit is per client IP as nginx reports it (X-Forwarded-For, trusted from the proxy on this host), so one noisy reader does not block others
test('the limiter is per IP from X-Forwarded-For; without trust every visitor shares one bucket', async () => {
  const url = await serve({ simulateLimit: 2 })
  const as = (ip) => post(url, { canvas: canvas() }, { 'X-Forwarded-For': ip })
  assert.strictEqual((await as('203.0.113.1')).status, 200)
  assert.strictEqual((await as('203.0.113.1')).status, 200)
  assert.strictEqual((await as('203.0.113.1')).status, 429)
  // another reader is unaffected
  assert.strictEqual((await as('203.0.113.2')).status, 200)
  // with trust switched off the header is ignored (it could be forged), so everyone is the proxy's address
  const shared = await serve({ simulateLimit: 2, trustProxy: false })
  const sharedAs = (ip) => post(shared, { canvas: canvas() }, { 'X-Forwarded-For': ip })
  assert.strictEqual((await sharedAs('203.0.113.1')).status, 200)
  assert.strictEqual((await sharedAs('203.0.113.2')).status, 200)
  assert.strictEqual((await sharedAs('203.0.113.3')).status, 429)
})

// Intent: only POST runs a design; nothing else under the path answers
test('GET /v1/simulate is a JSON 404', async () => {
  const url = await serve()
  const res = await fetch(`${url}/v1/simulate`)
  assert.strictEqual(res.status, 404)
  assert.deepStrictEqual(await res.json(), { error: 'Not found' })
})

// Intent: the window resets, and keys are counted separately; a fake clock makes this exact without sleeping
test('the IP limiter counts per key and starts a new window after a minute', () => {
  let t = 1000
  const limiter = createIpLimiter({ limit: 2, windowMs: 60000, now: () => t })
  const call = (ip) => {
    const res = { headers: {}, set(k, v) { this.headers[k] = v }, status(code) { this.code = code; return this }, json(body) { this.body = body } }
    let passed = false
    limiter({ ip }, res, () => { passed = true })
    return { passed, res }
  }
  assert.ok(call('a').passed)
  assert.ok(call('a').passed)
  const blocked = call('a')
  assert.strictEqual(blocked.passed, false)
  assert.strictEqual(blocked.res.code, 429)
  assert.strictEqual(blocked.res.headers['Retry-After'], '60')
  assert.ok(call('b').passed)
  t += 30000
  assert.strictEqual(call('a').res.headers['Retry-After'], '30')
  t += 30000
  assert.ok(call('a').passed)
})

// Intent: TRUST_PROXY text becomes what Express expects, defaults to the proxy on this host, and never trusts everything by accident
test('TRUST_PROXY parsing', () => {
  assert.strictEqual(parseTrustProxy(undefined), 'loopback')
  assert.strictEqual(parseTrustProxy(''), 'loopback')
  assert.strictEqual(parseTrustProxy('  '), 'loopback')
  assert.strictEqual(parseTrustProxy('loopback'), 'loopback')
  assert.strictEqual(parseTrustProxy('2'), 2)
  assert.strictEqual(parseTrustProxy('false'), false)
  assert.strictEqual(parseTrustProxy('10.0.0.0/8, 127.0.0.1'), '10.0.0.0/8, 127.0.0.1')
  // 'true' is passed through as text (Express refuses it as an address at startup) rather than meaning "trust everyone"
  assert.strictEqual(parseTrustProxy('true'), 'true')
})

// Intent: an IPv6 visitor holds a whole /64, so the key is the /64 prefix, and a mapped IPv4 address is that IPv4: one visitor, one bucket
test('the limiter key: IPv4 as is, IPv6 by its /64, mapped IPv4 as the IPv4', () => {
  assert.strictEqual(ipKey('203.0.113.7'), '203.0.113.7')
  // the same /64 in different spellings, and different host parts, give one key
  const prefix = '2001:db8:1:2::/64'
  for (const ip of ['2001:db8:1:2:3:4:5:6', '2001:DB8:1:2::9', '2001:0db8:0001:0002:ffff:ffff:ffff:ffff', '2001:db8:1:2::', '2001:db8:1:2:0:0:0:1%eth0']) assert.strictEqual(ipKey(ip), prefix, ip)
  // a different 4th hextet is a different visitor
  assert.notStrictEqual(ipKey('2001:db8:1:3::1'), prefix)
  // compressed prefixes expand correctly
  assert.strictEqual(ipKey('2001:db8::1'), '2001:db8:0:0::/64')
  assert.strictEqual(ipKey('::1'), '0:0:0:0::/64')
  assert.strictEqual(ipKey('::'), '0:0:0:0::/64')
  // mapped IPv4, dotted and hex
  assert.strictEqual(ipKey('::ffff:203.0.113.7'), '203.0.113.7')
  assert.strictEqual(ipKey('::FFFF:cb00:7107'), '203.0.113.7')
  assert.strictEqual(ipKey('0:0:0:0:0:ffff:203.0.113.7'), '203.0.113.7')
  // not mapped: ::ffff with a non-zero earlier hextet is an ordinary IPv6 address
  assert.strictEqual(ipKey('1::ffff:203.0.113.7'), '1:0:0:0::/64')
  // junk is used as given, never a crash
  for (const bad of ['garbage', '1:2:3:4:5:6:7:8:9', '::ffff:999.1.1.1', '1::2::3', 'g::1', undefined]) assert.strictEqual(ipKey(bad), String(bad))
})

// Intent: two addresses in one /64 share a bucket in the real middleware, and a mapped IPv4 shares with the plain one
test('the IP limiter buckets an IPv6 /64 together', () => {
  const limiter = createIpLimiter({ limit: 2, now: () => 1000 })
  const hit = (ip) => {
    let passed = false
    limiter({ ip }, { set() {}, status() { return this }, json() {} }, () => { passed = true })
    return passed
  }
  assert.ok(hit('2001:db8:1:2::1'))
  assert.ok(hit('2001:db8:1:2:aaaa::2'))
  assert.strictEqual(hit('2001:db8:1:2:bbbb::3'), false)
  assert.ok(hit('2001:db8:1:3::1'))
  assert.ok(hit('203.0.113.7'))
  assert.ok(hit('::ffff:203.0.113.7'))
  assert.strictEqual(hit('203.0.113.7'), false)
})

// Intent: a production request from loopback with no X-Forwarded-For means nginx is not forwarding the client IP (everyone shares one
// budget); the API says so once per process, never logs the header or address, and still limits as before
test('the IP limiter warns once in production when a loopback request has no X-Forwarded-For', () => {
  const realWarn = console.warn
  const realEnv = process.env.NODE_ENV
  const warnings = []
  console.warn = (...args) => warnings.push(args.join(' '))
  process.env.NODE_ENV = 'production'
  try {
    resetProxyWarning()
    const limiter = createIpLimiter({ limit: 100, now: () => 1000 })
    const res = { set() { return this }, status() { return this }, json() { return this } }
    let passed = 0
    const next = () => { passed += 1 }
    // with the header present (a real client behind nginx) nothing is logged, even from a loopback hop
    limiter({ ip: '127.0.0.1', headers: { 'x-forwarded-for': '203.0.113.9' } }, res, next)
    assert.strictEqual(warnings.length, 0)
    // a non-loopback address without the header is not this misconfiguration
    limiter({ ip: '203.0.113.9', headers: {} }, res, next)
    assert.strictEqual(warnings.length, 0)
    // loopback without the header: one warning, however many requests and whichever loopback form
    limiter({ ip: '127.0.0.1', headers: {} }, res, next)
    limiter({ ip: '::1', headers: {} }, res, next)
    limiter({ ip: '::ffff:127.0.0.1', headers: {} }, res, next)
    assert.strictEqual(warnings.length, 1)
    assert.match(warnings[0], /X-Forwarded-For/)
    assert.match(warnings[0], /ops\/DEPLOY\.md/)
    assert.doesNotMatch(warnings[0], /127\.0\.0\.1|::1/)
    // the guard never changes limiting: every request above still went through
    assert.strictEqual(passed, 5)
    // outside production the guard stays silent (dev and tests always run from loopback)
    process.env.NODE_ENV = 'test'
    resetProxyWarning()
    limiter({ ip: '127.0.0.1', headers: {} }, res, next)
    assert.strictEqual(warnings.length, 1)
  } finally {
    // restored even on a failed assertion, so one failure cannot leak a stubbed console or NODE_ENV into other tests
    console.warn = realWarn
    if (realEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = realEnv
    resetProxyWarning()
  }
})

// Intent: behind Cloudflare nginx can send X-Forwarded-For yet not restore the visitor IP, so req.ip is an edge address for everyone; the
// guard compares req.ip with CF-Connecting-IP and warns once, without logging either value, and never changes limiting
test('the IP limiter warns once in production when req.ip differs from CF-Connecting-IP', () => {
  const realWarn = console.warn
  const realEnv = process.env.NODE_ENV
  const warnings = []
  console.warn = (...args) => warnings.push(args.join(' '))
  process.env.NODE_ENV = 'production'
  try {
    resetProxyWarning()
    const limiter = createIpLimiter({ limit: 100, now: () => 1000 })
    const res = { set() { return this }, status() { return this }, json() { return this } }
    let passed = 0
    const next = () => { passed += 1 }
    // a correctly configured server: the same address, in plain, whitespace-padded and ::ffff: forms, must stay silent
    limiter({ ip: '203.0.113.9', headers: { 'x-forwarded-for': '203.0.113.9', 'cf-connecting-ip': '203.0.113.9' } }, res, next)
    limiter({ ip: '::ffff:203.0.113.9', headers: { 'x-forwarded-for': '203.0.113.9', 'cf-connecting-ip': ' 203.0.113.9 ' } }, res, next)
    limiter({ ip: '203.0.113.9', headers: { 'x-forwarded-for': '203.0.113.9', 'cf-connecting-ip': '::ffff:203.0.113.9' } }, res, next)
    // no CF-Connecting-IP header (not behind Cloudflare, or a direct call): nothing to compare
    limiter({ ip: '198.51.100.7', headers: { 'x-forwarded-for': '198.51.100.7' } }, res, next)
    assert.strictEqual(warnings.length, 0)
    // a mismatch (req.ip is a Cloudflare edge address): one warning however many requests follow
    limiter({ ip: '198.51.100.7', headers: { 'x-forwarded-for': '203.0.113.9', 'cf-connecting-ip': '203.0.113.9' } }, res, next)
    limiter({ ip: '198.51.100.8', headers: { 'x-forwarded-for': '203.0.113.10', 'cf-connecting-ip': '203.0.113.10' } }, res, next)
    assert.strictEqual(warnings.length, 1)
    assert.match(warnings[0], /CF-Connecting-IP/)
    assert.match(warnings[0], /ops\/DEPLOY\.md/)
    // visitor and edge addresses never reach the log
    assert.doesNotMatch(warnings[0], /\d+\.\d+\.\d+\.\d+|::/)
    // the loopback warning has its own flag, so both can fire
    limiter({ ip: '127.0.0.1', headers: {} }, res, next)
    assert.strictEqual(warnings.length, 2)
    assert.match(warnings[1], /X-Forwarded-For/)
    // the guard never changes limiting: every request above went through
    assert.strictEqual(passed, 7)
    // outside production it stays silent, and the reset re-arms it
    process.env.NODE_ENV = 'test'
    resetProxyWarning()
    limiter({ ip: '198.51.100.7', headers: { 'cf-connecting-ip': '203.0.113.9' } }, res, next)
    assert.strictEqual(warnings.length, 2)
    process.env.NODE_ENV = 'production'
    limiter({ ip: '198.51.100.7', headers: { 'cf-connecting-ip': '203.0.113.9' } }, res, next)
    assert.strictEqual(warnings.length, 3)
  } finally {
    // restored even on a failed assertion, so one failure cannot leak a stubbed console or NODE_ENV into other tests
    console.warn = realWarn
    if (realEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = realEnv
    resetProxyWarning()
  }
})
