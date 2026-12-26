// tests: the CDN simulator (plan phase L4d, 24-FORMATS.md section 17, CloudFront-shaped): hits and misses with
// X-Cache and Age, the TTL rules (default, origin headers clamped to min and max, no-store), TTL on the simulated clock,
// cache keys (query strings, headers, cookies, the per-user leak), what is never cached, error caching, stale serving
// while the origin fails, revalidation with 304, invalidation, the file checks and determinism.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { front, getPythonRuntime } = require('./judge2LldKit')

before(async () => { await getPythonRuntime() })

const CDN = `# cdn.yaml
cdn:
  origin: app
  behaviors:
    - path: "/links/*"
      cache: true
      ttl: { min_seconds: 5, default_seconds: 60, max_seconds: 300 }
      cache_key: { query_strings: [lang], headers: [X-Tenant] }
      serve_stale_seconds: 120
    - path: "/me"
      cache: true
    - path: "/all/*"
      cache: true
      cache_key: { query_strings: all, cookies: [session] }
      error_ttl_seconds: 30
    - path: "/fixed/*"
      cache: true
      respect_origin_headers: false
      ttl: { default_seconds: 10 }
    - path: "*"
      cache: false
`
// Why an origin that counts: a hit never reaches it, so `hits["n"]` tells hits from misses independently of headers.
const SETUP = `
def setup(seed=1):
    s = Sim(seed)
    srv = s.add("server", "app")
    hits = {"n": 0}
    state = {"cc": None, "status": 200, "etag": None}
    def page(req, copy):
        hits["n"] += 1
        h = {}
        if state["cc"]: h["Cache-Control"] = state["cc"]
        if state["etag"]:
            h["ETag"] = state["etag"]
            if req.headers.get("if-none-match") == state["etag"]:
                return Response(None, 304, h)
        h["Set-Cookie"] = "who=me"
        return JSONResponse({"n": hits["n"], "path": req.path, "user": req.headers.get("x-user")}, state["status"], h)
    for p in ("/links/{x}", "/me", "/all/{x}", "/fixed/{x}", "/other"):
        srv.add_route("GET", p, page)
    srv.add_route("POST", "/links/{x}", page)
    s.add("cdn", "cdn", **FILES["cdn"])
    s.wire()
    return s, srv, hits, state
def get(s, path, **kw):
    r = s.send("cdn", "GET", path, **kw)
    return r if isinstance(r, str) else [r[0], r[1].get("x-cache"), r[1].get("age"), r[2]["n"] if isinstance(r[2], dict) and "n" in r[2] else r[2]]
`
const run = (code, files = { cdn: CDN }) => front(SETUP + code, files)

// Why: the basic contract (24 17.3): a first GET is a MISS that reaches the origin, the next is a HIT that does not,
// with Age in whole seconds since it was stored; the default TTL ends it on the simulated clock (Decision 5).
test('miss, hit with Age, expiry at the default TTL', async () => {
  const out = await run(`
s, srv, hits, state = setup()
r = [get(s, "/links/a")]
s.clock.advance(30000); r.append(get(s, "/links/a"))
s.clock.advance(29000); r.append(get(s, "/links/a"))
s.clock.advance(2000); r.append(get(s, "/links/a"))
r + [hits["n"]]
`)
  assert.deepStrictEqual(out, [[200, 'MISS', undefined, 1], [200, 'HIT', '30', 1], [200, 'HIT', '59', 1],
    [200, 'MISS', undefined, 2], 2].map((x) => (Array.isArray(x) ? x.map((v) => (v === undefined ? null : v)) : x)))
})

// Why: CloudFront's TTL rules [S229]: s-maxage wins over max-age, the value is clamped into min..max, no-store is not
// stored when min is 0 (stored for the minimum when it is above 0), respect_origin_headers: false ignores the origin,
// and a TTL is fixed when stored (a later header change does not touch it).
test('TTL from origin headers: clamp to max and min, s-maxage first, no-store, ignore, fixed at store', async () => {
  const out = await run(`
def ttl_of(path, cc, behavior_path=None):
    s, srv, hits, state = setup(); state["cc"] = cc
    get(s, path)
    e = next(iter(s.parts["cdn"]._cache.values()), None)
    return None if e is None else (e.expires_ms - e.stored_ms) // 1000
r = [ttl_of("/links/a", "max-age=9999"), ttl_of("/links/a", "max-age=1"), ttl_of("/links/a", "max-age=100, s-maxage=200"),
     ttl_of("/links/a", "no-store"), ttl_of("/me", "no-store"), ttl_of("/fixed/a", "max-age=9999"), ttl_of("/me", None)]
s, srv, hits, state = setup(); state["cc"] = "max-age=10"
get(s, "/links/a"); state["cc"] = "max-age=300"
s.clock.advance(11000)
r + [get(s, "/links/a")[1]]
`)
  assert.deepStrictEqual(out, [300, 5, 200, 5, null, 10, 60, 'MISS'])
})

// Why: the cache key holds only what the behaviour names [S230]: listed query strings (others ignored), listed headers,
// all query strings, listed cookies. A header that the origin reads but the key ignores serves user A's page to user
// B: the classic leak a test must be able to show (24 17.2).
test('cache keys: query strings, headers, cookies, and the per-user leak', async () => {
  const out = await run(`
s, srv, hits, state = setup()
r = [get(s, "/links/a", query={"lang": "en", "utm": "1"}), get(s, "/links/a", query={"lang": "en", "utm": "2"}),
     get(s, "/links/a", query={"lang": "fr"}), get(s, "/links/a", headers={"X-Tenant": "t1"}),
     get(s, "/all/a", query={"x": "1"}), get(s, "/all/a", query={"x": "2"}),
     get(s, "/all/a", headers={"Cookie": "session=s1; other=1"}), get(s, "/all/a", headers={"Cookie": "session=s1; other=2"})]
a = s.send("cdn", "GET", "/me", headers={"X-User": "alice"})[2]["user"]
b = s.send("cdn", "GET", "/me", headers={"X-User": "bob"})[2]["user"]
[[x[1] for x in r], a, b]
`)
  assert.deepStrictEqual(out[0], ['MISS', 'HIT', 'MISS', 'MISS', 'MISS', 'MISS', 'MISS', 'HIT'])
  // Why null: X-User is not in /me's key, so CloudFront never sends it to the origin (twins/cdn/cloudfront.json)
  assert.deepStrictEqual([out[1], out[2]], [null, null])
})

// Why: what is never stored: POST (only GET and HEAD are cached [S232]), paths whose behaviour says cache: false, a
// request with Authorization unless the response allows sharing (RFC 9111, [S239]); Set-Cookie is dropped from a
// stored response so it is never replayed to another viewer [S239].
test('never cached: POST, cache: false, Authorization; Set-Cookie dropped from stored responses', async () => {
  const out = await run(`
s, srv, hits, state = setup()
post = [s.send("cdn", "POST", "/links/a")[1]["x-cache"] for _ in range(2)]
other = [get(s, "/other")[1] for _ in range(2)]
auth = [get(s, "/links/b", headers={"Authorization": "Bearer t"})[1] for _ in range(2)]
first = s.send("cdn", "GET", "/links/c")
state["cc"] = "public, max-age=60"
shared = [get(s, "/links/d", headers={"Authorization": "Bearer t"})[1], get(s, "/links/d")[1]]
[post, other, auth, "set-cookie" in first[1], shared, hits["n"]]
`)
  // Why HIT for the Authorization pair: CloudFront removes the header from a cached GET, so the answer is shared
  assert.deepStrictEqual(out, [['MISS', 'MISS'], ['MISS', 'MISS'], ['MISS', 'HIT'], false, ['MISS', 'HIT'], 7])
})

// Why: error caching [S232]: a 404 from the origin is remembered for error_ttl_seconds (or the origin's max-age if
// larger), so a fixed origin is not seen until then.
test('error caching: a 404 is kept for error_ttl_seconds', async () => {
  const out = await run(`
s, srv, hits, state = setup(); state["status"] = 404
r = [get(s, "/all/x")]
state["status"] = 200
s.clock.advance(29000); r.append(get(s, "/all/x"))
s.clock.advance(2000); r.append(get(s, "/all/x"))
r
`)
  assert.deepStrictEqual(out, [[404, 'MISS', null, 1], [404, 'HIT', '29', 1], [200, 'MISS', null, 2]])
})

// Why: 24 17.4: with the origin down and nothing stored the CDN answers 502 (refused) or 504 (slower than the origin
// response timeout, 30 s from capacity.yaml); an expired copy is served stale inside serve_stale_seconds, also when
// the origin answers 5xx, and not after the window.
test('origin failures: 502 and 504 without a copy; a stale copy inside the window', async () => {
  const out = await run(`
s, srv, hits, state = setup()
r = [get(s, "/links/a")]
srv.kill()
s.clock.advance(61000); r.append(get(s, "/links/a"))
r.append(get(s, "/links/new")[0:4:3])
s.clock.advance(120000); r.append(get(s, "/links/a")[0:4:3])
srv.restart(); state["status"] = 503; state["cc"] = None
s2, srv2, hits2, state2 = setup()
get(s2, "/links/a"); s2.clock.advance(61000); state2["status"] = 503
r.append(get(s2, "/links/a")[1])
srv2.slow(31000)
r.append(get(s2, "/links/zz")[0:4:3])
r
`)
  assert.deepStrictEqual(out[0], [200, 'MISS', null, 1])
  assert.deepStrictEqual(out[1], [200, 'HIT', '61', 1])
  assert.deepStrictEqual(out[2], [502, { error: 'bad_gateway' }])
  assert.deepStrictEqual(out[3], [502, { error: 'bad_gateway' }])
  assert.strictEqual(out[4], 'HIT')
  assert.deepStrictEqual(out[5], [504, { error: 'gateway_timeout' }])
})

// Why: revalidation [S229]: an expired copy with an ETag is checked with If-None-Match; a 304 keeps the stored body
// and gives it a new lifetime (Age starts again) without the origin sending the page again.
test('revalidation: 304 keeps the copy and renews it', async () => {
  const out = await run(`
s, srv, hits, state = setup(); state["etag"] = '"v1"'
r = [get(s, "/links/a")]
s.clock.advance(61000); r.append(get(s, "/links/a"))
s.clock.advance(1000); r.append(get(s, "/links/a"))
r + [hits["n"], s.parts["cdn"].stats()["revalidated"]]
`)
  assert.deepStrictEqual(out, [[200, 'MISS', null, 1], [200, 'HIT', '0', 1], [200, 'HIT', '1', 1], 2, 1])
})

// Why RFC 9111 4.3.4: a 304 updates the stored headers, so a 304 without Cache-Control keeps the stored max-age=300
// (not the behaviour's 60 s default): 100 s after the revalidation the copy is still a hit.
test('revalidation: a 304 without Cache-Control keeps the stored max-age', async () => {
  const out = await run(`
s, srv, hits, state = setup(); state["etag"] = '"v1"'; state["cc"] = "max-age=300"
r = [get(s, "/links/a")]
s.clock.advance(301000); state["cc"] = None; r.append(get(s, "/links/a"))
s.clock.advance(100000); r.append(get(s, "/links/a"))
r + [hits["n"]]
`)
  assert.deepStrictEqual(out, [[200, 'MISS', null, 1], [200, 'HIT', '0', 1], [200, 'HIT', '100', 1], 2])
})

// Why: Decision C7: the reader cannot purge, a test can: invalidating a path or a prefix drops those objects only.
test('invalidation by path and by prefix', async () => {
  const out = await run(`
s, srv, hits, state = setup()
for p in ("/links/a", "/links/b", "/all/c"):
    get(s, p)
cdn = s.parts["cdn"]
[cdn.invalidate("/links/a"), get(s, "/links/a")[1], get(s, "/links/b")[1], cdn.invalidate("/links/*"), cdn.invalidate("/nothing"),
 get(s, "/all/c")[1], cdn.stats()["objects"]]
`)
  assert.deepStrictEqual(out, [1, 'MISS', 'HIT', 2, 0, 'HIT', 1])
})

// Why: CloudFront's own checks at load, each at its line: min <= default <= max, the query string setting, unknown
// keys, a missing origin, an origin with no arrow.
test('file refusals carry their line', async () => {
  const bad = {
    ttl: 'cdn:\n  origin: app\n  behaviors:\n    - path: "*"\n      ttl: { min_seconds: 10, default_seconds: 5 }\n',
    qs: 'cdn:\n  origin: app\n  behaviors:\n    - path: "*"\n      cache_key: { query_strings: some }\n',
    key: 'cdn:\n  origin: app\n  behaviors:\n    - path: "*"\n      cahce: true\n',
    origin: 'cdn:\n  behaviors: []\n',
    arrow: 'cdn:\n  origin: elsewhere\n',
  }
  const out = await front(`{k: refusal("cdn", "cdn", FILES[k], arrows=["app"]) for k in FILES}`, bad)
  assert.deepStrictEqual(out.ttl, [5, 'behavior 1 ttl: the TTLs must satisfy min_seconds <= default_seconds <= max_seconds'])
  assert.deepStrictEqual(out.qs[0], 5)
  assert.deepStrictEqual(out.key[0], 5)
  assert.match(out.origin[1], /origin must be text \(required\)/)
  assert.deepStrictEqual(out.arrow[0], 2)
})

// Why: same seed, same trace.
test('determinism: the same run twice', async () => {
  const code = `
s, srv, hits, state = setup(9)
out = []
for i in range(6):
    s.clock.advance(20000)
    out.append(get(s, "/links/a") + [s.clock.now_ms])
out
`
  assert.deepStrictEqual(await run(code), await run(code))
})
