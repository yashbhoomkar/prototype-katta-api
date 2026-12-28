// tests: the server simulator (plan phase L4d, 24-FORMATS.md section 14, 21 section 7.2 step 4): Starlette's routing,
// FastAPI's handling of returns and raises, at least two copies with their own memory, the faults of a copy, the
// default /health, and the HTTP request/response types. Handlers are registered directly (L6 builds them from files).
const { test, before } = require('node:test')
const assert = require('node:assert')
const { front, getPythonRuntime } = require('./judge2LldKit')

before(async () => { await getPythonRuntime() })

// Why a shared app: most tests need the same routes; each test builds its own Sim, so no state is shared.
const APP = `
def app(sim, copies=2, name="app"):
    srv = sim.add("server", name, copies=copies)
    def remember(req, copy):
        copy.memory["n"] = copy.memory.get("n", 0) + 1
        return {"copy": copy.index, "n": copy.memory["n"]}
    srv.add_route("GET", "/count", remember)
    srv.add_route("GET", "/links/{code}", lambda req, copy: {"code": req.path_params["code"]})
    srv.add_route("GET", "/links/special", lambda req, copy: {"special": True})
    srv.add_route("POST", "/links", lambda req, copy: JSONResponse(req.json(), 201))
    srv.add_route("DELETE", "/links/{code}", lambda req, copy: Response(None, 204))
    def missing(req, copy):
        raise HTTPException(404, detail={"error": "not_found"})
    srv.add_route("GET", "/gone/{x}", missing)
    def plain(req, copy):
        raise HTTPException(409)
    srv.add_route("GET", "/conflict", plain)
    def boom(req, copy):
        raise KeyError("secret internals")
    srv.add_route("GET", "/boom", boom)
    srv.add_route("GET", "/go", lambda req, copy: RedirectResponse("/links/a b", status_code=302))
    srv.add_route("GET", "/nojson", lambda req, copy: {"s": {1, 2}})
    return srv
`

// Why: Starlette's rules are the contract (24 14.2): the FIRST registered route that matches wins (so a templated
// route registered before a literal one shadows it), a known path with the wrong method is 405 with Allow, an unknown
// path is the judge's 404 body, and HEAD on a GET route is 405 without a body, as FastAPI answers it (twin test/twins/http).
test('routing: first match wins, 405 with Allow, 404 body, HEAD is no GET, path params', async () => {
  const out = await front(APP + `
s = Sim(); app(s)
[s.send("app", "GET", "/links/abc"), s.send("app", "GET", "/links/special"), s.send("app", "PUT", "/links/abc"),
 s.send("app", "GET", "/nowhere"), s.send("app", "HEAD", "/links/abc")]
`)
  assert.deepStrictEqual(out[0], [200, { 'content-type': 'application/json' }, { code: 'abc' }])
  assert.deepStrictEqual(out[1][2], { code: 'special' })
  assert.deepStrictEqual(out[2], [405, { allow: 'DELETE, GET', 'content-type': 'application/json' }, { error: 'method_not_allowed' }])
  assert.deepStrictEqual(out[3], [404, { 'content-type': 'application/json' }, { error: 'not_found' }])
  assert.deepStrictEqual(out[4], [405, { allow: 'DELETE, GET', 'content-type': 'application/json' }, null])
})

// Why: FastAPI's conversions decide what the caller sees (24 14.2, Decision C1): a dict is JSON 200, a Response passes
// through, 204 has no body, HTTPException with a dict detail is the bare body and with none is {"detail": phrase},
// any other exception is 500 {"error": "internal"} with the cause only in the trace, and a redirect is 302 + Location.
test('responses: dict, Response, 204, HTTPException shapes, 500 internal, redirect, unserializable return', async () => {
  const out = await front(APP + `
s = Sim(); app(s)
ctxs = []
from katta.parts.base import CallContext, Request as PR
def detail(path):
    ctx = CallContext(s.clock, s.rand)
    r = s.parts["app"].handle(PR("HTTP", (HttpRequest("GET", path),), {}), ctx)
    return [r.status_code, ctx.detail]
[s.send("app", "POST", "/links", body=b'{"url": "x"}'), s.send("app", "DELETE", "/links/a"),
 s.send("app", "GET", "/gone/1"), s.send("app", "GET", "/conflict"), s.send("app", "GET", "/boom"),
 detail("/boom"), s.send("app", "GET", "/go"), s.send("app", "GET", "/nojson")[0]]
`)
  assert.deepStrictEqual(out[0], [201, { 'content-type': 'application/json' }, { url: 'x' }])
  assert.deepStrictEqual(out[1], [204, {}, null])
  assert.deepStrictEqual(out[2][2], { error: 'not_found' })
  assert.deepStrictEqual(out[3].slice(0, 1).concat([out[3][2]]), [409, { detail: 'Conflict' }])
  assert.deepStrictEqual(out[4][2], { error: 'internal' })
  assert.strictEqual(JSON.stringify(out[4]).includes('secret'), false)
  assert.deepStrictEqual(out[5][1].error, { kind: 'KeyError', message: "'secret internals'" })
  assert.deepStrictEqual(out[6].slice(0, 2), [302, { location: '/links/a%20b' }])
  assert.strictEqual(out[7], 500)
})

// Why: 21 section 7.2 step 4: always at least two copies called in turn, each with its own memory, so a counter kept
// in a module global gives different answers per copy; a canvas value of 1 still runs two copies.
test('copies: at least two, called in turn, each with its own memory', async () => {
  const out = await front(APP + `
s = Sim(); srv = app(s, copies=1)
[len(srv.copies)] + [s.send("app", "GET", "/count")[2] for _ in range(4)]
`)
  assert.deepStrictEqual(out, [2, { copy: 1, n: 1 }, { copy: 2, n: 1 }, { copy: 1, n: 2 }, { copy: 2, n: 2 }])
})

// Why: the copy faults the load balancer tests rely on: a killed copy refuses (the other serves), a named copy that is
// down refuses, all down refuses at once, and a restart is a new process with empty memory (data in memory is lost).
test('faults: kill one copy, kill all, a named down copy, restart wipes memory', async () => {
  const out = await front(APP + `
s = Sim(); srv = app(s)
r = [s.send("app", "GET", "/count")[2]]
srv.kill(copy=2)
r += [s.send("app", "GET", "/count")[2], s.send("app", "GET", "/count")[2], s.send("app", "GET", "/count", copy=2)]
srv.kill()
t = s.clock.now_ms
r += [s.send("app", "GET", "/count"), s.clock.now_ms - t, srv.down]
srv.restart(copy=1)
r += [s.send("app", "GET", "/count")[2], srv.copies[0].generation, srv.stats()["restarts"]]
r
`)
  assert.deepStrictEqual(out, [{ copy: 1, n: 1 }, { copy: 1, n: 2 }, { copy: 1, n: 3 }, 'ConnectRefused',
    'ConnectRefused', 1, true, { copy: 1, n: 1 }, 1, 1])
})

// Why: Decision C6: a caller that stops waiting does not cancel the work; a slow copy past the caller's timeout gives
// NoAnswer after the handler ran (its memory changed), and the caller's clock stops at its deadline.
test('slow copy: the caller times out, the work still happened', async () => {
  const out = await front(APP + `
s = Sim(); srv = app(s)
srv.slow(3000, copy=1)
r = [s.send("app", "GET", "/count", timeout_ms=1000, copy=1), s.clock.now_ms, srv.copies[0].memory, srv.stats()["timed_out"]]
r.append(s.send("app", "GET", "/count", timeout_ms=1000, copy=2)[0])
r
`)
  assert.deepStrictEqual(out, ['NoAnswer', 1000, { n: 1 }, 1, 200])
})

// Why: a copy killed while its request runs (a fault during a nested call) closes the connection: the caller gets
// ConnectionClosed (ALB's 502 cause) even though the handler's writes happened.
test('a copy that dies mid-request closes the connection', async () => {
  const out = await front(APP + `
s = Sim(); srv = app(s)
def dies(req, copy):
    copy.memory["wrote"] = True
    srv.kill(copy=copy.index)
    return {"ok": True}
srv.add_route("POST", "/die", dies)
[s.send("app", "POST", "/die", copy=1), srv.copies[0].memory]
`)
  assert.deepStrictEqual(out, ['ConnectionClosed', { wrote: true }])
})

// Why: Decision C5: GET /health answers 200 on every copy unless the reader defines it; a reader's /health decides the
// probe's status; a down or too-slow copy gives no answer (None), which the balancer counts as a failed check.
test('health probe: default /health, reader /health, down and slow copies', async () => {
  const out = await front(APP + `
s = Sim(); srv = app(s)
r = [srv.probe(1, "/health", 5000), s.send("app", "GET", "/health")[2]]
srv.kill(copy=2); r.append(srv.probe(2, "/health", 5000))
srv.slow(6000, copy=1); r.append(srv.probe(1, "/health", 5000))
s2 = Sim(); srv2 = app(s2)
def sick(req, copy):
    raise HTTPException(503)
srv2.add_route("GET", "/health", sick)
r += [srv2.probe(1, "/health", 5000), srv2.probe(1, "/nope", 5000), srv.stats()["requests"]]
r
`)
  assert.deepStrictEqual(out, [200, { status: 'ok' }, null, null, 503, 404, 1])
})

// Why: the Network contract lets a DNS check probe a server as a whole (copy=None): healthy while any live copy
// answers, no answer once every copy is down.
test('health probe of the whole server: any live copy answers', async () => {
  const out = await front(APP + `
s = Sim(); srv = app(s)
r = [srv.probe(None, "/health", 5000)]
srv.kill(copy=1); r.append(srv.probe(None, "/health", 5000))
srv.kill(copy=2); r.append(srv.probe(None, "/health", 5000))
r
`)
  assert.deepStrictEqual(out, [200, 200, null])
})

// Why: routes the subset cannot serve are refused when the file loads, with a message naming the problem (24 14.2),
// and a canvas copy count of the wrong type stops the world.
test('route and copy refusals', async () => {
  const out = await front(APP + `
s = Sim(); srv = app(s)
def err(fn):
    try:
        fn(); return "ok"
    except PartConfigError as e:
        return e.message
[err(lambda: srv.add_route("OPTIONS", "/x", lambda r, c: 1)), err(lambda: srv.add_route("GET", "x", lambda r, c: 1)),
 err(lambda: srv.add_route("GET", "/x/{id:int}", lambda r, c: 1)), err(lambda: srv.add_route("GET", "/x/{a}/{a}", lambda r, c: 1)),
 err(lambda: Sim().add("server", "b", copies="two"))]
`)
  assert.match(out[0], /method 'OPTIONS' is not available/)
  assert.match(out[1], /must start with '\/'/)
  assert.match(out[2], /type hint/)
  assert.match(out[3], /names a parameter twice/)
  assert.match(out[4], /copies must be a whole number/)
})

// Why: the request and response types are what L6 hands the reader: Starlette's names (query_params, path_params,
// client.host), case-insensitive headers, JSONResponse's compact rendering, HTTPException's default detail.
test('HTTP types: request attributes, headers, JSON rendering, HTTPException', async () => {
  const out = await front(`
req = HttpRequest("get", "/a", query={"q": 1, "b": True}, headers={"X-Thing": "v"}, body='{"k": 1}', client_ip="198.51.100.7")
h = Headers({"Retry-After": 2})
[req.method, req.url, req.query_params, req.headers["x-thing"], req.json(), req.client.host,
 h["retry-after"], "RETRY-AFTER" in h, JSONResponse({"é": [1, 2]}).body.decode(), str(HTTPException(404)),
 HTTPException(418).detail, Response("hi", media_type="text/plain").headers.to_dict()]
`)
  assert.deepStrictEqual(out, ['GET', '/a?q=1&b=true', { q: '1', b: 'true' }, 'v', { k: 1 }, '198.51.100.7', '2', true,
    '{"é":[1,2]}', '404: Not Found', "I'm a Teapot", { 'content-type': 'text/plain; charset=utf-8' }])
})

// Why: same seed, same trace: two identical runs give identical responses and clocks (no wall clock, no hash order).
test('determinism: the same run twice gives the same answers and times', async () => {
  const code = APP + `
s = Sim(7); srv = app(s); srv.slow(5, copy=2)
[s.send("app", "GET", "/count") + [s.clock.now_ms] for _ in range(5)]
`
  assert.deepStrictEqual(await front(code), await front(code))
})
