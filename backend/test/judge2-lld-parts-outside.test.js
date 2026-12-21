// tests: the outside service stand-in (plan phase L4d, 24-FORMATS.md section 20) and the reader's `http` client
// (24 section 14.4): resources, validation, the Idempotency-Key draft's rules, scripted failures, rate limits, slow
// answers and dropped connections, the read-only file's checks; then the client end to end in a world: httpx's
// shapes, its exceptions, the "charged twice" retry, and determinism.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { front, runWorld, outsidePart, getPythonRuntime } = require('./judge2LldKit')

before(async () => { await getPythonRuntime() })

const PAY = `# payments.yaml (read-only)
outside_service:
  name: payments
  base_path: /v1
  endpoints:
    - route: "POST /charges"
      request: { amount: integer, currency: string, note: "string?" }
      success: { status: 201, body: { id: string, amount: integer, status: "succeeded" } }
      errors:
        - { status: 402, body: { error: "card_declined" } }
        - { status: 429, headers: { Retry-After: "2" } }
      idempotency_key: supported
    - route: "GET /charges/{id}"
      success: { status: 200, body: { id: string, status: string } }
      errors:
        - { status: 404, body: { error: "no_such_charge" } }
    - route: "POST /refunds"
      request: { charge: string }
      success: { status: 201, body: { id: string, charge: string } }
      idempotency_key: required
  rate_limit: { requests_per_second: 5 }
  timeout_hint_seconds: 5
`
const SETUP = `
def setup(seed=1, **spec):
    s = Sim(seed)
    p = s.add("external-service", "payments", **FILES["pay"], **spec)
    return s, p
def charge(s, amount=1200, key=None, timeout_ms=None, **extra):
    h = {"Idempotency-Key": key} if key else {}
    body = json.dumps({"amount": amount, "currency": "usd", **extra}).encode()
    return s.send("payments", "POST", "/v1/charges", body=body, headers=h, timeout_ms=timeout_ms)
`
const run = (code) => front(SETUP + code, { pay: PAY })

// Why: the stand-in's own behaviour (24 20.2/20.4): a POST creates a resource with a seeded id, echoing request fields
// into the documented success body; GET by id reads it or answers the documented 404; a body with a missing or
// mistyped field is 422 invalid_<field>; a path outside base_path or the endpoints is 404, another method 405.
test('resources: create, read, documented 404, 422 validation, 404 and 405', async () => {
  const out = await run(`
s, p = setup()
made = charge(s)
cid = made[2]["id"]
[made, s.send("payments", "GET", "/v1/charges/" + cid)[2], s.send("payments", "GET", "/v1/charges/nope")[0:3:2],
 charge(s, amount="12")[0:3:2], s.send("payments", "POST", "/v1/charges", body=b'{"currency": "usd"}')[2],
 charge(s, note=5)[2], s.send("payments", "GET", "/charges")[0], s.send("payments", "DELETE", "/v1/charges")[0],
 len(p.snapshot()["resources"]["/charges"])]
`)
  assert.strictEqual(out[0][0], 201)
  assert.match(out[0][2].id, /^pay_[0-9a-f]{24}$/)
  assert.deepStrictEqual({ ...out[0][2], id: 'x' }, { id: 'x', amount: 1200, status: 'succeeded' })
  assert.deepStrictEqual(out[1], out[0][2])
  assert.deepStrictEqual(out[2], [404, { error: 'no_such_charge' }])
  assert.deepStrictEqual(out[3], [422, { error: 'invalid_amount' }])
  assert.deepStrictEqual(out[4], { error: 'invalid_amount' })
  assert.deepStrictEqual(out[5], { error: 'invalid_note' })
  assert.deepStrictEqual(out.slice(6), [404, 405, 1])
})

// Why: the Idempotency-Key draft's rules [S284], Decision C15: the same key and body replays the first answer and
// charges once; quotes around the key are optional; the same key with another body is 422; a required key that is
// missing is 400; a key whose first request is still running is 409; a request without a key creates every time.
test('Idempotency-Key: replay, quotes, 422 reuse, 400 required, 409 in progress, no key no protection', async () => {
  const out = await run(`
s, p = setup()
a = charge(s, key="order-1"); b = charge(s, key='"order-1"'); c = charge(s, amount=99, key="order-1")
d = s.send("payments", "POST", "/v1/refunds", body=b'{"charge": "x"}')
p._keys["busy"] = (("POST", "/v1/charges", b"{}"), None)
e = s.send("payments", "POST", "/v1/charges", body=b"{}", headers={"Idempotency-Key": "busy"})
s.clock.advance(2000)
f = [charge(s)[2]["id"], charge(s)[2]["id"]]
[a == b, c[0:3:2], d[0:3:2], e[0:3:2], f[0] != f[1], len(p.snapshot()["resources"]["/charges"]), p.stats()["replayed"]]
`)
  assert.deepStrictEqual(out, [true, [422, { error: 'idempotency_key_reused' }], [400, { error: 'idempotency_key_required' }],
    [409, { error: 'request_in_progress' }], true, 3, 1])
})

// Why: what the tests script (21 4.1): a status for the next n calls fails BEFORE the work (no charge) and uses the
// file's documented body and headers for that status; fail_next is n x 503; every 429 carries Retry-After; scripts
// for one route leave the others alone; an unknown route or a bad value is refused loudly.
test('scripts: documented error bodies, fail_next, Retry-After, per route, refusals', async () => {
  const out = await run(`
s, p = setup()
p.script(route="POST /charges", status=402)
p.script(fail_next=2)
r = [charge(s)[0:3:2], s.send("payments", "GET", "/v1/charges/x")[0], charge(s)[0], charge(s)[0]]
p.script(status=429)
r.append(charge(s)[0:2])
p.script(route="POST /refunds", status=500)
r.append(charge(s)[0])
def err(**kw):
    try:
        p.script(**kw); return "ok"
    except ValueError as e:
        return str(e)
r + [len(p.snapshot()["resources"]["/charges"]), err(route="GET /nope"), err(status=200), err(drop="sideways")]
`)
  assert.deepStrictEqual(out[0], [402, { error: 'card_declined' }])
  assert.deepStrictEqual(out.slice(1, 4), [503, 503, 201])
  assert.deepStrictEqual(out[4], [429, { 'retry-after': '2', 'content-type': 'application/json' }])
  assert.strictEqual(out[5], 201)
  assert.strictEqual(out[6], 2)
  assert.match(out[7], /no endpoint 'GET \/nope'/)
  assert.match(out[8], /status must be an int from 400 to 599/)
  assert.match(out[9], /drop must be/)
})

// Why: the failures a retry loop must handle (24 20.2): a slow answer past the caller's timeout is NoAnswer but the
// charge happened (the outcome is unknown, not failed); a connection dropped before the work leaves nothing, after the
// work leaves a charge; a killed service refuses; the rate limit answers 429 with Retry-After; a wrong key is 401.
test('slow, dropped, killed, rate limited, unauthorized', async () => {
  const out = await run(`
s, p = setup()
p.script(latency_ms=3000)
slow = charge(s, timeout_ms=1000)
r = [slow, s.clock.now_ms, len(p.snapshot()["resources"]["/charges"])]
p.script(drop="before"); r.append(charge(s))
p.script(drop="after"); r.append(charge(s))
r.append(len(p.snapshot()["resources"]["/charges"]))
p.kill(); r.append(charge(s)); p.restart()
s.clock.advance(5000)
p.script(latency_ms=0, times=10)   # instant answers, so six calls fall inside one second
r.append([charge(s)[0] for _ in range(6)])
r.append(charge(s)[1].get("retry-after"))
s2, p2 = setup(api_key="sk_test")
r.append(s2.send("payments", "GET", "/v1/charges/x")[0])
r.append(s2.send("payments", "GET", "/v1/charges/x", headers={"Authorization": "Bearer sk_test"})[0])
r + [[c["outcome"] for c in p.snapshot()["calls"]][:4]]
`)
  assert.deepStrictEqual(out.slice(0, 7), ['NoAnswer', 1000, 1, 'ConnectionClosed', 'ConnectionClosed', 2, 'ConnectRefused'])
  assert.deepStrictEqual(out[7], [201, 201, 201, 201, 201, 429])
  assert.strictEqual(out[8], '1')
  assert.deepStrictEqual(out.slice(9, 11), [401, 404])
  assert.deepStrictEqual(out[11], ['done', 'dropped_before_work', 'dropped_after_work', 'done'])
})

// Why: the read-only file is still checked at load, each mistake at its line, so a problem author learns at once.
test('file refusals carry their line', async () => {
  const bad = {
    type: 'outside_service:\n  endpoints:\n    - route: "POST /a"\n      request: { amount: money }\n',
    route: 'outside_service:\n  endpoints:\n    - route: "SEND /a"\n',
    status: 'outside_service:\n  endpoints:\n    - route: "GET /a"\n      errors:\n        - { status: 200 }\n',
    idem: 'outside_service:\n  endpoints:\n    - route: "POST /a"\n      idempotency_key: maybe\n',
    base: 'outside_service:\n  base_path: v1\n',
  }
  const out = await front(`{k: refusal("external-service", "pay", FILES[k]) for k in FILES}`, bad)
  assert.deepStrictEqual(out.type[0], 4)
  assert.deepStrictEqual(out.route[0], 3)
  assert.deepStrictEqual(out.status[0], 5)
  assert.deepStrictEqual(out.idem[0], 4)
  assert.deepStrictEqual(out.base[0], 2)
})

// ---- the reader's http client, end to end in a world ------------------------------------------------------------

// Why: Decision C9: every 429 carries {"error": "too_many_requests"}; a scripted 429 on a route whose file documents
// no 429 body gets it by default (as a scripted 503 gets service_unavailable).
test('scripts: a 429 with no documented body says too_many_requests', async () => {
  const out = await run(`
s, p = setup()
p.script(route="GET /charges/{id}", status=429)
r = s.send("payments", "GET", "/v1/charges/x")
[r[0], r[1]["retry-after"], r[2]]
`)
  assert.deepStrictEqual(out, [429, '1', { error: 'too_many_requests' }])
})

// Why httpx's redirect rules (Decision C2): 303 and 302 turn every method but HEAD into GET, 301 turns only a POST
// into GET, 307 keeps the method; switching to GET drops the body. A fake hop answers the redirect, then echoes.
test('http client: redirect methods and bodies follow httpx', async () => {
  const out = await front(`
from katta.clients.http import Client
def call(host, req, t_ms):
    if req.path.startswith("/r/"):
        return Response(None, int(req.path[3:]), {"Location": "/echo"}), 0
    return JSONResponse({"method": req.method, "body": req.body.decode()}), 0
c = Client(call, {"svc"}, "svc", 5.0, None, True)
def go(method, status):
    r = c.request(method, "/r/%d" % status, content=None if method == "HEAD" else "x")
    return "HEAD" if method == "HEAD" else [r.json()["method"], r.json()["body"]]
[go("PUT", 302), go("DELETE", 303), go("POST", 301), go("PUT", 301), go("POST", 307), go("HEAD", 302)]
`)
  assert.deepStrictEqual(out, [['GET', ''], ['GET', ''], ['GET', ''], ['PUT', 'x'], ['POST', 'x'], 'HEAD'])
})

const world = (code, calls) => runWorld({ code, parts: [outsidePart('payments', PAY)], calls: calls || [{ module: 'app', function: 'handle' }] })

// Why: httpx's shapes are what the reader codes against (24 14.4): status_code, case-insensitive headers, json(),
// is_success, reason_phrase, simulated elapsed; no exception for a 4xx until raise_for_status(), whose message is
// httpx's own; `get` takes no json= (a TypeError, as in httpx).
test('http client: httpx response shape, raise_for_status message, keyword sets', async () => {
  const { trace } = await world(`
from katta import http, httpx
pay = http("payments", timeout=3.0)
def handle():
    r = pay.post("/v1/charges", json={"amount": 500, "currency": "usd"}, headers={"Idempotency-Key": "k1"})
    out = [r.status_code, r.is_success, r.reason_phrase, r.headers["Content-Type"], r.json()["status"],
           r.elapsed.total_seconds(), str(r.url), r.request.method]
    miss = pay.get("/v1/charges/nope")
    out += [miss.status_code, miss.is_client_error]
    try:
        miss.raise_for_status()
    except httpx.HTTPStatusError as e:
        out += [str(e).split("\\n")[0], e.response.status_code, isinstance(e, httpx.HTTPError)]
    try:
        pay.get("/v1/charges/x", json={"a": 1})
    except TypeError:
        out.append("TypeError")
    return out
`)
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  assert.deepStrictEqual(trace.response, [201, true, 'Created', 'application/json', 'succeeded', 0.2,
    'http://payments/v1/charges', 'POST', 404, true, "Client error '404 Not Found' for url 'http://payments/v1/charges/nope'",
    404, true, 'TypeError'])
  assert.deepStrictEqual(trace.hops.map((h) => [h.part, h.operation, h.detail && h.detail.status]),
    [['app', 'handle', undefined], ['payments', 'POST /v1/charges', 201], ['payments', 'GET /v1/charges/nope', 404]])
})

// Why: the "charged twice" lesson (24 20.2): a slow provider makes the client raise httpx.ReadTimeout although the
// charge happened; retrying without an Idempotency-Key charges again, retrying with the same key replays the first
// answer. The script is a world action (Decision: tests script the stand-in), and the default timeout is httpx's 5 s.
test('http client: ReadTimeout with the work done; retry without and with an Idempotency-Key', async () => {
  const code = `
from katta import http, httpx
pay = http("payments")
def attempt(key):
    h = {"Idempotency-Key": key} if key else {}
    for _ in range(2):
        try:
            return pay.post("/v1/charges", json={"amount": 1, "currency": "usd"}, headers=h).status_code
        except httpx.TimeoutException as e:
            last = [type(e).__name__, isinstance(e, httpx.ReadTimeout), str(e), e.request.url]
    return last
def plain():
    return attempt(None)
def keyed():
    return attempt("order-7")
`
  const slow = { part: 'payments', action: 'script', args: { times: 1, latency_ms: 6000 } }
  const { result } = await world(code, [
    { actions: [slow], module: 'app', function: 'plain' },
    { actions: [{ part: 'payments', action: 'snapshot' }] },
    { actions: [{ part: 'payments', action: 'flush' }, slow], module: 'app', function: 'keyed' },
    { actions: [{ part: 'payments', action: 'snapshot' }] },
  ])
  assert.strictEqual(result.traces[0].response, 201)
  assert.strictEqual(result.action_results[1].result.resources['/charges'].length, 2)  // charged twice
  assert.strictEqual(result.traces[1].response, 201)
  assert.strictEqual(result.action_results[4].result.resources['/charges'].length, 1)  // charged once
  assert.deepStrictEqual(result.action_results[4].result.calls.map((c) => c.outcome), ['done', 'replayed'])
  assert.strictEqual(result.traces[0].hops[1].outcome, 'NoAnswer')
  assert.strictEqual(result.traces[0].hops[1].end_ms - result.traces[0].hops[1].start_ms, 5000)
})

// Why: the other transport failures map to httpx's exceptions (24 14.4): an unknown host and a killed part are
// ConnectError, a dropped connection is RemoteProtocolError; `httpx.Timeout` works; `import httpx` is refused with a
// message that says where the names are.
test('http client: ConnectError, RemoteProtocolError, Timeout object, import refused', async () => {
  const { trace } = await world(`
from katta import http, httpx
def name(fn):
    try:
        fn()
        return "ok"
    except httpx.HTTPError as e:
        return [type(e).__name__, str(e)]
def handle():
    return [name(lambda: http("nobody").get("/x")),
            name(lambda: http("payments", timeout=httpx.Timeout(0.1)).get("/v1/charges/x")),
            name(lambda: http("payments", timeout=None).get("/v1/charges/x"))]
`, [{ actions: [{ part: 'payments', action: 'script', args: { latency_ms: 200 } }], module: 'app', function: 'handle' }])
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  assert.deepStrictEqual(trace.response, [['ConnectError', '[Errno -2] Name or service not known'], ['ReadTimeout', 'timed out'], 'ok'])
  const killed = await world(`
from katta import http, httpx
def handle():
    try:
        http("payments").get("/v1/charges/x")
    except httpx.ConnectError as e:
        return str(e)
`, [{ actions: [{ part: 'payments', action: 'kill' }], module: 'app', function: 'handle' }])
  assert.strictEqual(killed.trace.response, '[Errno 111] Connection refused')
  const dropped = await world(`
from katta import http, httpx
def handle():
    try:
        http("payments").post("/v1/charges", json={"amount": 1, "currency": "usd"})
    except httpx.RemoteProtocolError as e:
        return [str(e), isinstance(e, httpx.TransportError)]
`, [{ actions: [{ part: 'payments', action: 'script', args: { drop: 'after' } }], module: 'app', function: 'handle' }])
  assert.deepStrictEqual(dropped.trace.response, ['Server disconnected without sending a response.', true])
  const { result } = await runWorld({ code: 'import httpx\ndef handle():\n    return 1\n', parts: [outsidePart('payments', PAY)] })
  assert.strictEqual(result.ok, false)
  assert.match(JSON.stringify(result.violations), /use `from katta import http, httpx` instead/)
})

// Why: same seed, same trace: generated ids, times and outcomes depend only on the seed and the simulated clock.
test('determinism: the same world twice', async () => {
  const code = `
from katta import http
pay = http("payments")
def handle():
    return [pay.post("/v1/charges", json={"amount": i, "currency": "usd"}).json()["id"] for i in range(3)]
`
  const a = await world(code)
  const b = await world(code)
  assert.deepStrictEqual(a.trace, b.trace)
  assert.notDeepStrictEqual((await runWorld({ code, seed: 2, parts: [outsidePart('payments', PAY)], calls: [{ module: 'app', function: 'handle' }] })).trace.response, a.trace.response)
})
