// tests: the API gateway simulator (plan phase L4d, 24-FORMATS.md section 16, API Gateway HTTP API route shape):
// route selection, token-bucket throttling with Retry-After, api_key and JWT auth, body size limits, the integration
// timeout, 502/503 for a missing or broken integration, the file checks and determinism.
const { test, before } = require('node:test')
const assert = require('node:assert')
const crypto = require('node:crypto')
const { front, getPythonRuntime } = require('./judge2LldKit')

before(async () => { await getPythonRuntime() })

const GW = `# gateway.yaml
api_gateway:
  integration_timeout_seconds: 2
  routes:
    - route: "GET /links/{code}"
      target: app
      throttle: { rate_per_second: 2, burst: 3 }
    - route: "GET /links/top"
      target: app
    - route: "ANY /links/{code}"
      target: app
    - route: "POST /links"
      target: app
      auth: api_key
      max_body_bytes: 20
    - route: "GET /me"
      target: app
      auth: jwt
    - route: "GET /admin"
      target: app
      auth: jwt
      scopes: [admin]
    - route: "GET /dead"
      target: ghost
  jwt: { issuer: "https://login.example.test/", audience: "links-api" }
`
const SECRET = 'test-only-secret'
// Why tokens are signed here: the judge signs test JWTs with a test-only secret (24 16.5, repo rule 3).
function jwt(claims, secret = SECRET, alg = 'HS256') {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const head = `${b64({ alg, typ: 'JWT' })}.${b64(claims)}`
  return `${head}.${crypto.createHmac('sha256', secret).update(head).digest('base64url')}`
}
// Why 2026-01-01 epoch seconds: the simulated clock starts there (clock.py EPOCH_MS).
const NOW_S = 1767225600
const SETUP = `
def setup(seed=1):
    s = Sim(seed)
    srv = s.add("server", "app")
    srv.add_route("GET", "/links/top", lambda req, copy: {"route": "top"})
    srv.add_route("GET", "/links/{code}", lambda req, copy: {"route": "code", "xff": req.headers.get("x-forwarded-for"),
                                                              "proto": req.headers.get("x-forwarded-proto")})
    srv.add_route("DELETE", "/links/{code}", lambda req, copy: {"route": "any"})
    srv.add_route("POST", "/links", lambda req, copy: JSONResponse({"made": True}, 201))
    srv.add_route("GET", "/me", lambda req, copy: {"me": True})
    srv.add_route("GET", "/admin", lambda req, copy: {"admin": True})
    s.add("api-gateway", "gw", api_keys=["k-123"], jwt_secret="${SECRET}", **FILES["gw"])
    s.wire()
    return s, srv
`
const run = (code, files = { gw: GW }) => front(SETUP + code, files)

// Why: HTTP API picks the most specific route (24 16.2, [S214]): a literal path beats a variable one, a named method
// beats ANY, $default catches the rest; with no $default an unknown path is 404 and a known path with another method
// is 405 (24 16.4). The gateway adds X-Forwarded-For and -Proto (https) for the integration.
test('route selection: literal, variable, ANY, 404 and 405; forwarded headers', async () => {
  const out = await run(`
s, srv = setup()
[s.send("gw", "GET", "/links/top")[2], s.send("gw", "GET", "/links/abc")[2], s.send("gw", "DELETE", "/links/abc")[2],
 s.send("gw", "GET", "/nowhere"), s.send("gw", "PUT", "/links")[0]]
`)
  assert.deepStrictEqual(out[0], { route: 'top' })
  assert.deepStrictEqual(out[1], { route: 'code', xff: '192.0.2.10', proto: 'https' })
  assert.deepStrictEqual(out[2], { route: 'any' })
  assert.deepStrictEqual(out[3], [404, { 'content-type': 'application/json' }, { error: 'not_found' }])
  assert.strictEqual(out[4], 405)
})

// Why: the token bucket of 24 16.2 [S208]: a full bucket lets `burst` requests through at once, the next gets 429
// with an integer Retry-After (Decision C9) and {"error": "too_many_requests"}, and tokens come back at
// rate_per_second on the simulated clock, counted exactly (Decision C11); other routes have their own bucket.
test('throttling: burst, 429 with Retry-After, refill at the rate, per-route buckets', async () => {
  const out = await run(`
s, srv = setup()
burst = [s.send("gw", "GET", "/links/a")[0] for _ in range(4)]
over = s.send("gw", "GET", "/links/a")
other = s.send("gw", "GET", "/links/top")[0]
s.clock.advance(300)
early = s.send("gw", "GET", "/links/a")[0]
s.clock.advance(1000)
again = [s.send("gw", "GET", "/links/a")[0] for _ in range(2)]
[burst, over, other, early, again, s.parts["gw"].stats()["routes"]["GET /links/{code}"]]
`)
  assert.deepStrictEqual(out[0], [200, 200, 200, 429])
  assert.deepStrictEqual(out[1], [429, { 'retry-after': '1', 'content-type': 'application/json' }, { error: 'too_many_requests' }])
  assert.strictEqual(out[2], 200)
  assert.strictEqual(out[3], 429)
  assert.deepStrictEqual(out[4], [200, 200])  // 2 tokens per second came back
  assert.deepStrictEqual(out[5], { requests: 8, throttled: 3 })
})

// Why: auth as 24 16.4 gives it: a missing or wrong x-api-key is 403, a missing, badly signed, expired or wrong-issuer
// JWT is 401, a valid token for another audience or without the route's scope is 403; "Bearer " is optional [S215].
test('auth: api_key 403; JWT 401 and 403 causes; Bearer optional', async () => {
  const good = jwt({ iss: 'https://login.example.test/', aud: 'links-api', exp: NOW_S + 60, scope: 'read admin' })
  const cases = {
    nokey: ['POST', '/links', {}], badkey: ['POST', '/links', { 'x-api-key': 'nope' }], key: ['POST', '/links', { 'x-api-key': 'k-123' }],
    nojwt: ['GET', '/me', {}], good: ['GET', '/me', { Authorization: `Bearer ${good}` }], bare: ['GET', '/me', { Authorization: good }],
    badsig: ['GET', '/me', { Authorization: `Bearer ${jwt({ iss: 'https://login.example.test/', aud: 'links-api', exp: NOW_S + 60 }, 'other')}` }],
    expired: ['GET', '/me', { Authorization: `Bearer ${jwt({ iss: 'https://login.example.test/', aud: 'links-api', exp: NOW_S })}` }],
    issuer: ['GET', '/me', { Authorization: `Bearer ${jwt({ iss: 'https://evil.test/', aud: 'links-api', exp: NOW_S + 60 })}` }],
    alg: ['GET', '/me', { Authorization: `Bearer ${jwt({ iss: 'https://login.example.test/', aud: 'links-api', exp: NOW_S + 60 }, SECRET, 'none')}` }],
    aud: ['GET', '/me', { Authorization: `Bearer ${jwt({ iss: 'https://login.example.test/', aud: ['other'], exp: NOW_S + 60 })}` }],
    scope: ['GET', '/admin', { Authorization: `Bearer ${jwt({ iss: 'https://login.example.test/', aud: 'links-api', exp: NOW_S + 60, scp: ['read'] })}` }],
    admin: ['GET', '/admin', { Authorization: `Bearer ${good}` }],
  }
  const out = await run(`
s, srv = setup()
C = json.loads(${JSON.stringify(JSON.stringify(cases))})
{k: s.send("gw", m, p, headers=h)[0:3:2] for k, (m, p, h) in C.items()}
`)
  assert.deepStrictEqual(out.nokey, [403, { error: 'forbidden' }])
  assert.deepStrictEqual(out.badkey[0], 403)
  assert.deepStrictEqual(out.key, [201, { made: true }])
  assert.deepStrictEqual(out.nojwt, [401, { error: 'unauthorized' }])
  assert.deepStrictEqual(out.good, [200, { me: true }])
  assert.deepStrictEqual(out.bare[0], 200)
  for (const k of ['badsig', 'expired', 'issuer', 'alg']) assert.strictEqual(out[k][0], 401, k)
  assert.deepStrictEqual(out.aud, [403, { error: 'forbidden' }])
  assert.strictEqual(out.scope[0], 403)
  assert.deepStrictEqual(out.admin, [200, { admin: true }])
})

// Why: max_body_bytes answers 413 before auth or the integration runs (24 16.2); the integration timeout gives 504
// with the work done (Decision C6); a refusing target gives 502, and a route whose target is not connected gives 503
// (24 16.4: "503 if no integration is attached").
test('413 size limit, 504 integration timeout, 502 refused target, 503 no integration', async () => {
  const out = await run(`
s, srv = setup()
big = s.send("gw", "POST", "/links", headers={"x-api-key": "k-123"}, body=b"x" * 21)
srv.slow(3000)
slow = s.send("gw", "GET", "/links/top")
t = s.clock.now_ms
srv.slow(0); srv.kill()
down = s.send("gw", "GET", "/links/top")
[big, slow, down[0:3:2], s.send("gw", "GET", "/dead")[0:3:2], s.parts["gw"].stats()["gateway_errors"]]
`)
  assert.deepStrictEqual(out[0], [413, { 'content-type': 'application/json' }, { error: 'payload_too_large' }])
  assert.deepStrictEqual(out[1][2], { error: 'gateway_timeout' })
  assert.deepStrictEqual(out[2], [502, { error: 'bad_gateway' }])
  assert.deepStrictEqual(out[3], [503, { error: 'service_unavailable' }])
  assert.deepStrictEqual(out[4], { 413: 1, 504: 1, 502: 1, 503: 1 })
})

// Why: $default catches every request no route matches [S214], so no 404 or 405 comes from the gateway itself.
test('$default catches the rest', async () => {
  const out = await run(`
s, srv = setup()
[s.send("gw", "GET", "/links/top")[2], s.send("gw", "PUT", "/anything")[0:3:2]]
`, { gw: 'api_gateway:\n  routes:\n    - route: "$default"\n      target: app\n' })
  assert.deepStrictEqual(out, [{ route: 'top' }, [404, { error: 'not_found' }]])  // the server's own 404
})

// Why: each file mistake is refused at its line: greedy variables (24 16.2 "propose later"), duplicate route keys,
// jwt auth without a jwt block, a timeout over HTTP API's 30 s, a body cap over the gateway's payload limit, a
// target with no arrow.
test('file refusals carry their line', async () => {
  const bad = {
    greedy: 'api_gateway:\n  routes:\n    - route: "GET /{proxy+}"\n      target: app\n',
    dup: 'api_gateway:\n  routes:\n    - route: "GET /a"\n      target: app\n    - route: "GET /a"\n      target: app\n',
    jwt: 'api_gateway:\n  routes:\n    - route: "GET /a"\n      target: app\n      auth: jwt\n',
    timeout: 'api_gateway:\n  integration_timeout_seconds: 31\n',
    body: 'api_gateway:\n  routes:\n    - route: "GET /a"\n      target: app\n      max_body_bytes: 99999999999\n',
    method: 'api_gateway:\n  routes:\n    - route: "FETCH /a"\n      target: app\n',
    arrow: 'api_gateway:\n  routes:\n    - route: "GET /a"\n      target: elsewhere\n',
  }
  const out = await front(`{k: refusal("api-gateway", "gw", FILES[k], arrows=["app"]) for k in FILES}`, bad)
  assert.deepStrictEqual(out.greedy, [3, 'route 1: greedy path variables ({proxy+}) are not available yet; name each segment'])
  assert.deepStrictEqual(out.dup, [5, "route 2: route 'GET /a' is declared twice"])
  assert.deepStrictEqual(out.jwt, [5, 'route 1: auth: jwt needs a `jwt:` block with issuer and audience'])
  assert.deepStrictEqual(out.timeout[0], 2)
  assert.deepStrictEqual(out.body[0], 5)
  assert.match(out.method[1], /unknown method 'FETCH'/)
  assert.deepStrictEqual(out.arrow[0], 4)
})

// Why: same seed, same trace: throttling and timing depend only on the simulated clock.
test('determinism: the same run twice', async () => {
  const code = `
s, srv = setup(5)
out = []
for i in range(8):
    s.clock.advance(150 * i)
    out.append(s.send("gw", "GET", "/links/a")[0:2] + [s.clock.now_ms])
out
`
  assert.deepStrictEqual(await run(code), await run(code))
})
