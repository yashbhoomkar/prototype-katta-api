// tests: the function simulator (plan phase L4c part 2, 24-FORMATS.md section 12, Decisions part B 11 to 14): the
// HTTP API payload v2.0 event, the proxy-integration response rules (502 malformed, 502 on a raise, 504 on timeout,
// 429 when the concurrency cap is reached), the SQS and SNS trigger events, cold starts and min_warm, seeded request
// ids and the stage-1 timeout-versus-visibility check. Handlers are registered directly (L6 builds them from files).
const { test, before } = require('node:test')
const assert = require('node:assert')
const { front, getPythonRuntime, loadLatencyTable, runWorld, queuePart } = require('./judge2LldKit')
const { FUNCTION_IDLE_GAP_MS } = require('../judge2/lld/load/latencyTable')

before(async () => { await getPythonRuntime() })

const LAT = loadLatencyTable().function
// Why: every exact latency below is the capacity.yaml number, so a changed estimate does not break the tests' intent.
const WARM_MS = LAT.invoke_ms
const COLD_MS = LAT.invoke_ms + LAT.cold_start_ms

// Why a shared helper: each test builds its own Sim and function with one handler; `ctx()` is a fresh CallContext for
// the trigger methods the world's consumer runtime calls directly.
const FN = `
def fn(sim, handler, init=None, name="fn", **spec):
    f = sim.add("function", name, **spec)
    f.set_handler(handler, init)
    return f
def ok(body=None, status=200):
    return {"statusCode": status, "headers": {"Content-Type": "application/json"}, "body": json.dumps(body)}
def detail_of(sim, name, req):
    ctx = CallContext(sim.clock, sim.rand)
    r = sim.parts[name].handle(Request("HTTP", (req,), {}), ctx)
    return [r.status_code, ctx.detail]
def took(sim, f):
    t0 = sim.clock.now_ms
    out = f()
    return [out, sim.clock.now_ms - t0]
`

// Why: 24 12.2 lists the v2 fields the reader's code reads (method, rawPath, queryStringParameters, body); the exact
// object proves the shape, including the lowercase headers, the client address from X-Forwarded-For, the empty keys
// left out on a GET, and the text body with isBase64Encoded false on a POST.
test('HTTP event: payload v2.0 for a GET with a query and a POST with a body', async () => {
  const out = await front(FN + `
s = Sim(); seen = []
def h(event, context, env):
    seen.append(event)
    return ok({"n": len(seen)})
fn(s, h)
r1 = s.send("fn", "GET", "/links", query={"code": "abc", "n": 2}, headers={"User-Agent": "t/1", "X-Forwarded-For": "203.0.113.5, 10.0.0.2"})
r2 = s.send("fn", "POST", "/links", body=b'{"url": "https://x"}', headers={"Content-Type": "application/json", "Cookie": "a=1; b=2"})
[r1, r2, seen]
`)
  const [r1, r2, seen] = out
  assert.deepStrictEqual(r1, [200, { 'content-type': 'application/json' }, { n: 1 }])
  assert.deepStrictEqual(r2[2], { n: 2 })
  const id = seen[0].requestContext.requestId
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.deepStrictEqual(seen[0], {
    version: '2.0', routeKey: '$default', rawPath: '/links', rawQueryString: 'code=abc&n=2',
    headers: { 'user-agent': 't/1', 'x-forwarded-for': '203.0.113.5, 10.0.0.2' },
    queryStringParameters: { code: 'abc', n: '2' },
    requestContext: {
      accountId: '000000000000', apiId: 'katta00001', domainName: 'katta00001.execute-api.us-east-1.amazonaws.com',
      domainPrefix: 'katta00001',
      http: { method: 'GET', path: '/links', protocol: 'HTTP/1.1', sourceIp: '203.0.113.5', userAgent: 't/1' },
      requestId: id, routeKey: '$default', stage: '$default', time: '01/Jan/2026:00:00:00 +0000', timeEpoch: 1767225600000,
    },
    isBase64Encoded: false,
  })
  const post = seen[1]
  assert.strictEqual(post.requestContext.http.method, 'POST')
  assert.strictEqual(post.requestContext.http.sourceIp, '192.0.2.10')
  assert.strictEqual(post.body, '{"url": "https://x"}')
  assert.strictEqual(post.isBase64Encoded, false)
  assert.strictEqual('queryStringParameters' in post, false)
  assert.deepStrictEqual(post.cookies, ['a=1', 'b=2'])
  assert.strictEqual('cookie' in post.headers, false)
  assert.strictEqual(post.requestContext.timeEpoch, 1767225600000 + COLD_MS)
})

// Why: 24 12.3's own example answers a redirect as statusCode 302 with a Location header and an empty body; the caller
// must get exactly that, no content type invented, and a base64 body must arrive as its bytes.
test('HTTP response: 302 redirect, 204 drops its body, base64 body decoded', async () => {
  const out = await front(FN + `
s = Sim()
answers = {"/go": {"statusCode": 302, "headers": {"Location": "https://example.com/a"}, "body": ""},
           "/none": {"statusCode": 204, "body": "ignored"},
           "/bin": {"statusCode": 200, "headers": {"X-N": 3}, "body": "aGk=", "isBase64Encoded": True}}
fn(s, lambda event, context, env: answers[event["rawPath"]])
[s.send("fn", "GET", "/go"), s.send("fn", "GET", "/none"), s.send("fn", "GET", "/bin")]
`)
  assert.deepStrictEqual(out[0], [302, { location: 'https://example.com/a' }, null])
  assert.deepStrictEqual(out[1], [204, {}, null])
  assert.deepStrictEqual(out[2], [200, { 'x-n': '3' }, 'hi'])
})

// Why: Decision 12, a return that is not the proxy-integration dict is a 502; the reason goes to the trace so the
// reader learns what was wrong (no statusCode, a dict body, a typo'd key, bad base64), while the caller sees only 502.
test('HTTP response: a malformed return is 502 bad_gateway with the reason in the trace', async () => {
  const out = await front(FN + `
s = Sim()
bad = [None, "hello", {"body": "x"}, {"statusCode": "200"}, {"statusCode": 200, "body": {"a": 1}},
       {"statusCode": 200, "header": {}}, {"statusCode": 200, "isBase64Encoded": True, "body": "!!"},
       {"statusCode": 200, "headers": {"X": [1]}}]
def h(event, context, env):
    return bad[int(event["rawPath"][1:])]
f = fn(s, h)
res = [detail_of(s, "fn", HttpRequest("GET", "/%d" % k)) for k in range(len(bad))]
[s.send("fn", "GET", "/0"), [[r[0], r[1]["error"]["message"]] for r in res], f.stats()["errors"]]
`)
  assert.deepStrictEqual(out[0], [502, { 'content-type': 'application/json' }, { error: 'bad_gateway' }])
  assert.ok(out[1].every((r) => r[0] === 502))
  const reasons = out[1].map((r) => r[1])
  assert.match(reasons[0], /NoneType, not a dict with statusCode/)
  assert.match(reasons[1], /str, not a dict/)
  assert.match(reasons[2], /statusCode must be an int/)
  assert.match(reasons[3], /statusCode must be an int/)
  assert.match(reasons[4], /body must be a string \(json\.dumps/)
  assert.match(reasons[5], /unknown response key 'header'/)
  assert.match(reasons[6], /not valid base64/)
  assert.match(reasons[7], /header 'X' must be text/)
  assert.strictEqual(out[2], 9)
})

// Why: 24 12.4, an uncaught exception is a function error the caller sees as 502 with Lambda's errorMessage and
// errorType (field names unverified), never a stack trace; the environment stays warm (the runtime caught it).
test('HTTP errors: an uncaught exception is 502 with errorMessage and errorType', async () => {
  const out = await front(FN + `
s = Sim()
def h(event, context, env):
    raise LookupError("no such code")
f = fn(s, h)
r = s.send("fn", "GET", "/x")
[r, took(s, lambda: s.send("fn", "GET", "/x"))[1], f.stats()["errors"], f.stats()["cold_starts"]]
`)
  assert.deepStrictEqual(out[0], [502, { 'content-type': 'application/json' }, { errorMessage: 'no such code', errorType: 'LookupError' }])
  assert.deepStrictEqual(out.slice(1), [WARM_MS, 2, 1])
})

// Why: 24 12.4 and 12.2, a run longer than timeout_seconds is cut off: the caller gets 504 at the deadline, the
// handler's context counts down on the simulated clock, the environment is reset (the next run is cold), and a slow
// fault that pushes a warm run past the deadline times out the same way, costing exactly the timeout.
test('HTTP errors: a timeout is 504, remaining time counts down, the environment is reset', async () => {
  const out = await front(FN + `
s = Sim(); seen = []; inits = []
def h(event, context, env):
    seen.append(context.get_remaining_time_in_millis())
    if event["rawPath"] == "/slow":
        s.clock.advance(2500)
    seen.append(context.get_remaining_time_in_millis())
    return ok({})
f = fn(s, h, init=lambda env: inits.append(env.generation), timeout_seconds=2)
r = s.send("fn", "GET", "/slow")
after = s.send("fn", "GET", "/fast")[0]
f.slow(3000)
slowed = took(s, lambda: s.send("fn", "GET", "/fast"))
st = f.stats()
[r, seen, after, inits, slowed[0][0], slowed[1], st["timeouts"], st["cold_starts"]]
`)
  assert.deepStrictEqual(out[0], [504, { 'content-type': 'application/json' }, { error: 'gateway_timeout' }])
  assert.deepStrictEqual(out[1].slice(0, 2), [2000, 0])
  assert.strictEqual(out[2], 200)
  assert.deepStrictEqual(out[3], [0, 1])
  assert.strictEqual(out[4], 504)
  assert.strictEqual(out[5], 2000 + WARM_MS)
  assert.deepStrictEqual(out.slice(6), [2, 2])
})

// Why: 24 12.2, `max_concurrency` counts runs in flight across environments; a request that arrives while the cap is
// reached gets 429 (TooManyRequestsException, with Decision C9's Retry-After and body) and a queue batch is reported
// "throttled" so it waits, not failed. A nested call to the same function is how runs overlap in one process.
test('concurrency: the cap gives HTTP 429 and a throttled queue batch, not a failure', async () => {
  const out = await front(FN + `
s = Sim(); inner = []
msg = {"MessageId": "m1", "ReceiptHandle": "h1", "MD5OfBody": "x", "Body": "b"}
def h(event, context, env):
    if event.get("rawPath") == "/outer":
        inner.append(f.can_run())
        inner.append(s.send("fn", "GET", "/inner"))
        inner.append(f.run_queue_batch("orders", [msg], CallContext(s.clock, s.rand)))
    return ok({"env": env.index})
f = fn(s, h, max_concurrency=1)
outer = s.send("fn", "GET", "/outer")
st = f.stats()
[outer, inner, f.can_run(), st["throttles"], st["invocations"], st["errors"], st["in_flight"]]
`)
  assert.deepStrictEqual(out[0][2], { env: 1 })
  assert.strictEqual(out[1][0], false)
  assert.deepStrictEqual(out[1][1], [429, { 'retry-after': '1', 'x-amzn-errortype': 'TooManyRequestsException', 'content-type': 'application/json' }, { error: 'too_many_requests' }])
  assert.deepStrictEqual(out[1][2], { outcome: 'throttled', delete: [], request_id: null, error: null })
  assert.deepStrictEqual(out.slice(2), [true, 2, 1, 0, 0])
})

// Why: 24 12.2's SQS record fields with stable ARN and region, and the batch rule of the first build: return means
// every message is deleted, a raise means none is (the whole batch comes back after its visibility timeout).
test('queue trigger: Records event, delete on return, whole batch kept on a raise', async () => {
  const out = await front(FN + `
s = Sim(); seen = []
msgs = [{"MessageId": "m1", "ReceiptHandle": "h1", "MD5OfBody": "d1", "Body": '{"a": 1}', "Attributes": {"ApproximateReceiveCount": "2"}},
        {"MessageId": "m2", "ReceiptHandle": "h2", "MD5OfBody": "d2", "Body": "two"}]
def h(event, context, env):
    seen.append(event)
    if any(r["body"] == "boom" for r in event["Records"]):
        raise ValueError("bad record")
    return {"batchItemFailures": [{"itemIdentifier": "m1"}]}
f = fn(s, h, trigger="queue")
good = f.handle(Request("QUEUE_BATCH", ("orders", msgs)), CallContext(s.clock, s.rand))
bad = f.run_queue_batch("orders", [{"MessageId": "m3", "ReceiptHandle": "h3", "MD5OfBody": "d3", "Body": "boom"}], CallContext(s.clock, s.rand))
f.kill()
down = f.run_queue_batch("orders", msgs, CallContext(s.clock, s.rand))
[seen[0], good, bad, down["outcome"], f.stats()["errors"]]
`)
  const rec = { eventSource: 'aws:sqs', eventSourceARN: 'arn:aws:sqs:us-east-1:000000000000:orders', awsRegion: 'us-east-1', messageAttributes: {} }
  assert.deepStrictEqual(out[0], { Records: [
    { messageId: 'm1', receiptHandle: 'h1', body: '{"a": 1}', attributes: { ApproximateReceiveCount: '2' }, md5OfBody: 'd1', ...rec },
    { messageId: 'm2', receiptHandle: 'h2', body: 'two', attributes: {}, md5OfBody: 'd2', ...rec },
  ] })
  assert.strictEqual(out[1].outcome, 'ok')
  assert.deepStrictEqual(out[1].delete, ['h1', 'h2'])
  assert.deepStrictEqual([out[2].outcome, out[2].delete, out[2].error], ['error', [], { errorMessage: 'bad record', errorType: 'ValueError' }])
  assert.deepStrictEqual(out.slice(3), ['unavailable', 1])
})

// Why: a pub/sub subscription to a function is a push the world takes from the topic (take_push_deliveries); the
// event is the SNS Records shape with Message holding exactly the published text (Decided by Claude, see
// function_events.push_event), and a function is accepted as a push target when the topic links.
test('pub/sub push trigger: SNS Records event from a real topic delivery', async () => {
  const rt = await getPythonRuntime()
  const out = rt.evalTrusted(`
import json
from katta.world import World
from katta.parts.base import CallContext, Request
latency = json.loads(${JSON.stringify(JSON.stringify(loadLatencyTable()))})
topics = {"topics": {"order_events": {"subscriptions": [{"to": "notify_fn"}]}}}
app = "from katta import topic\\ndef handle():\\n    topic('order_events').publish(Message='{\\"order\\": 1}', Subject='paid', MessageAttributes={'kind': {'DataType': 'String', 'StringValue': 'paid'}})\\n    return 1\\n"
w = World(3, {"app.py": app}, parts=[{"name": "events", "kind": "pubsub", "config": topics},
                                     {"name": "notify_fn", "kind": "function", "trigger": "pubsub"}], latency=latency)
fnp = w._parts["notify_fn"]
seen = []
fnp.set_handler(lambda event, context, env: seen.append(event))
w.request("app", "handle")
w.clock.advance(1000)
d = w.perform("events", "take_push", {"target": "notify_fn"})[0]
res = fnp.handle(Request("PUSH", (d,)), CallContext(w.clock, w.rand))
[w.part_errors, seen[0], res["outcome"], d["message_id"]]
`)
  assert.deepStrictEqual(out[0], [])
  const sns = out[1].Records[0].Sns
  assert.deepStrictEqual(Object.keys(out[1].Records[0]), ['EventSource', 'EventVersion', 'Sns'])
  assert.strictEqual(out[1].Records[0].EventSource, 'aws:sns')
  assert.deepStrictEqual(sns, {
    Type: 'Notification', MessageId: out[3], TopicArn: 'arn:aws:sns:us-east-1:000000000000:order_events', Subject: 'paid',
    Message: '{"order": 1}', Timestamp: sns.Timestamp, MessageAttributes: { kind: { Type: 'String', Value: 'paid' } },
  })
  assert.match(sns.Timestamp, /^2026-01-01T00:00:00\.\d{3}Z$/)
  assert.strictEqual(out[2], 'ok')
})

// Why: Decision 14, module-level code runs once per environment and again after an idle gap: the first call and a
// call after the gap are cold (init reruns, memory starts empty, the surcharge is added), calls in between are warm
// and keep the environment's memory; a gap one millisecond short stays warm.
test('cold start: init reruns after the idle gap and costs the surcharge; warm calls do not', async () => {
  const out = await front(FN + `
s = Sim(); inits = []
def init(env):
    inits.append(env.generation)
    env.memory["hits"] = 0
def h(event, context, env):
    env.memory["hits"] += 1
    return ok({"hits": env.memory["hits"], "gen": env.generation})
f = fn(s, h, init=init)
call = lambda: took(s, lambda: s.send("fn", "GET", "/")[2])
a = call(); b = call()
s.advance(${FUNCTION_IDLE_GAP_MS} - 1); c = call()
s.advance(${FUNCTION_IDLE_GAP_MS}); d = call()
[a, b, c, d, inits, f.stats()["cold_starts"], f.stats()["invocations"]]
`)
  assert.deepStrictEqual(out[0], [{ hits: 1, gen: 0 }, COLD_MS])
  assert.deepStrictEqual(out[1], [{ hits: 2, gen: 0 }, WARM_MS])
  assert.deepStrictEqual(out[2], [{ hits: 3, gen: 0 }, WARM_MS])
  assert.deepStrictEqual(out[3], [{ hits: 1, gen: 1 }, COLD_MS])
  assert.deepStrictEqual(out.slice(4), [[0, 1], 2, 4])
})

// Why: Decision 14 and 24 12.5, a min_warm environment is provisioned ahead (no surcharge on its first call) and never
// goes cold; a run that overlaps it starts a second, cold environment with its own module memory, so state kept in
// memory differs between environments.
test('min_warm: provisioned environments never go cold; an overlapping run gets its own memory', async () => {
  const out = await front(FN + `
s = Sim(); inits = []; inner = []
def init(env):
    inits.append(env.index)
    env.memory["n"] = 0
def h(event, context, env):
    env.memory["n"] += 1
    if event["rawPath"] == "/nest":
        inner.append(s.send("fn", "GET", "/")[2])
    return ok({"env": env.index, "n": env.memory["n"]})
f = fn(s, h, init=init, min_warm=1, max_concurrency=3)
call = lambda p: took(s, lambda: s.send("fn", "GET", p)[2])
a = call("/")
s.advance(${FUNCTION_IDLE_GAP_MS} * 5); b = call("/")
c = call("/nest")
[a, b, c[0], inner, inits, f.stats()["cold_starts"], f.stats()["environments"]]
`)
  assert.deepStrictEqual(out[0], [{ env: 1, n: 1 }, WARM_MS])
  assert.deepStrictEqual(out[1], [{ env: 1, n: 2 }, WARM_MS])
  assert.deepStrictEqual(out[2], { env: 1, n: 3 })
  assert.deepStrictEqual(out[3], [{ env: 2, n: 1 }])
  assert.deepStrictEqual(out.slice(4), [[1, 2], 1, 2])
})

// Why: plan section 5, no randomness: aws_request_id comes from the world's seeded stream, so the same seed gives the
// same ids in the same order (traces match browser and server), another seed gives others, and the HTTP event's
// requestId is the invocation's id.
test('request ids: seeded, repeatable per seed, different across seeds', async () => {
  const out = await front(FN + `
def ids(seed):
    s = Sim(seed); got = []
    def h(event, context, env):
        got.append([context.aws_request_id, event["requestContext"]["requestId"]])
        return ok({})
    fn(s, h)
    for _ in range(3):
        s.send("fn", "GET", "/")
    return got
[ids(1), ids(1), ids(2)]
`)
  assert.deepStrictEqual(out[0], out[1])
  assert.notDeepStrictEqual(out[0], out[2])
  assert.ok(out[0].every(([a, b]) => a === b))
  assert.strictEqual(new Set(out[0].map(([a]) => a)).size, 3)
})

// Why: Decision 13, stage 1 refuses a queue-fed function whose timeout outlasts the queue's visibility timeout (equal
// is allowed), and the canvas settings are refused when the platform itself would refuse them.
test('static checks: timeout versus visibility timeout, and the canvas settings', async () => {
  const out = await front(FN + `
from katta.parts.function import check_queue_timeout
def err(f):
    try:
        f()
        return None
    except PartConfigError as e:
        return e.message
def bad(**spec):
    return err(lambda: Sim().add("function", "fn", **spec))
[err(lambda: check_queue_timeout(30, 30, "worker_fn", "orders")), err(lambda: check_queue_timeout(60, 30, "worker_fn", "orders")),
 bad(timeout_seconds=0), bad(timeout_seconds=${LAT.timeout_max_s + 1}), bad(timeout_seconds=True), bad(max_concurrency=0),
 bad(min_warm=3, max_concurrency=2), bad(trigger="cron"), bad(min_warm=2, max_concurrency=2)]
`)
  assert.strictEqual(out[0], null)
  assert.match(out[1], /function 'worker_fn' has timeout_seconds 60, longer than the visibility timeout of queue 'orders' \(30 s\)/)
  assert.match(out[2], /timeout_seconds must be a whole number from 1 to 1800, got 0/)
  assert.match(out[3], /timeout_seconds must be a whole number/)
  assert.match(out[4], /got True/)
  assert.match(out[5], /max_concurrency must be a whole number from 1/)
  assert.match(out[6], /min_warm must be a whole number from 0 to 2, got 3/)
  assert.match(out[7], /trigger must be one of http, queue, pubsub, schedule/)
  assert.strictEqual(out[8], null)
})

// Why: Failable, a killed function refuses HTTP at once (a gateway turns that into 502) and a restart is a redeploy,
// so every environment is cold again and module memory is gone.
test('faults: kill refuses, restart makes every environment cold', async () => {
  const out = await front(FN + `
s = Sim()
def init(env):
    env.memory["n"] = 0
def h(event, context, env):
    env.memory["n"] += 1
    return ok({"n": env.memory["n"]})
f = fn(s, h, init=init)
s.send("fn", "GET", "/"); s.send("fn", "GET", "/")
f.kill()
refused = s.send("fn", "GET", "/")
f.restart()
[refused, s.send("fn", "GET", "/")[2], f.stats()["cold_starts"]]
`)
  assert.deepStrictEqual(out, ['ConnectRefused', { n: 1 }, 2])
})

// Why (PR #151 review): Lambda discards an environment whose module-level code raised, so the failed call is a 502
// and the next call runs init again in a fresh module: empty memory and a new generation, not the half-run one.
test('init error: the environment is reset, so the next call starts from a fresh module', async () => {
  const out = await front(FN + `
s = Sim(); seen = []
def init(env):
    seen.append([env.generation, dict(env.memory)])
    env.memory["half"] = True
    if env.generation == 0:
        raise RuntimeError("config missing")
def h(event, context, env):
    return ok({"gen": env.generation})
f = fn(s, h, init=init)
first = s.send("fn", "GET", "/")
second = s.send("fn", "GET", "/")
[first[0], first[2], second[2], seen, f.stats()["errors"]]
`)
  assert.deepStrictEqual(out[0], 502)
  assert.deepStrictEqual(out[1], { errorMessage: 'config missing', errorType: 'RuntimeError' })
  assert.deepStrictEqual(out[2], { gen: 1 })
  assert.deepStrictEqual(out[3], [[0, {}], [1, {}]])
  assert.strictEqual(out[4], 1)
})

// Why (PR #151 review): a run that raises after its deadline already passed is one timeout (the caller got 504 at the
// deadline), never an error and a timeout at once; and a fault while building the event is the simulator's bug, so
// it raises out of the trigger instead of being blamed on the reader as a function error.
test('a late raise is one timeout; an event-building fault raises loudly', async () => {
  const out = await front(FN + `
s = Sim(); calls = []
def h(event, context, env):
    calls.append(1)
    s.clock.advance(2500)
    raise ValueError("too late")
f = fn(s, h, timeout_seconds=2)
r = s.send("fn", "GET", "/")
st = f.stats()
try:
    f.run_push({"topic": "t"}, CallContext(s.clock, s.rand))
    loud = None
except KeyError as e:
    loud = str(e)
[r[0], st["timeouts"], st["errors"], loud, len(calls)]
`)
  assert.deepStrictEqual(out, [504, 1, 0, "'message_id'", 1])
})

// Why (PR #151 review): SNS's Lambda event carries a Binary attribute's value as the base64 of its bytes (the event
// is JSON); String and Number keep their text.
test('push event: a Binary message attribute is base64, String and Number stay text', async () => {
  const out = await front(FN + `
s = Sim(); seen = []
f = fn(s, lambda event, context, env: seen.append(event), trigger="pubsub")
d = {"topic": "t", "topic_arn": "arn:aws:sns:us-east-1:000000000000:t", "message_id": "m1", "message": "hi",
     "timestamp_ms": 0, "subject": None, "attributes": {
         "blob": {"DataType": "Binary", "BinaryValue": b"\\x00\\xffok"},
         "kind": {"DataType": "String", "StringValue": "paid"},
         "n": {"DataType": "Number", "StringValue": "3"}}}
f.run_push(d, CallContext(s.clock, s.rand))
seen[0]["Records"][0]["Sns"]["MessageAttributes"]
`)
  assert.deepStrictEqual(out, {
    blob: { Type: 'Binary', Value: Buffer.from([0, 255, 111, 107]).toString('base64') },
    kind: { Type: 'String', Value: 'paid' }, n: { Type: 'Number', Value: '3' },
  })
})

// Why (PR #151 review): with no max_concurrency the account's default concurrency (capacity.yaml concurrency_max)
// still caps runs in flight; a table with an account limit of 1 makes a nested call the overflowing run.
test('concurrency: with no max_concurrency the account limit still throttles', async () => {
  const lat = loadLatencyTable()
  const small = { ...lat, function: { ...lat.function, concurrency_max: 1 } }
  const out = await front(FN + `
s = Sim(); inner = []
def h(event, context, env):
    if event["rawPath"] == "/outer":
        inner.append(f.can_run())
        inner.append(s.send("fn", "GET", "/inner")[0])
    return ok({})
f = fn(s, h)
outer = s.send("fn", "GET", "/outer")[0]
[outer, inner, f.can_run(), f.stats()["throttles"]]
`, {}, small)
  assert.deepStrictEqual(out, [200, [false, 429], true, 1])
})

// Why: the two promises a design relies on. At the deadline nothing later happens (not even from an `except Exception`),
// and an event nobody waits for is kept in the function's dead-letter queue after its retries (twin case `timeout`).
test('timeout: later writes never happen; an Event invoke that keeps failing ends in the dead-letter queue', async () => {
  const fnFile = `from katta.aws import boto3
import time
sqs = boto3.client("sqs")

def url(name):
    return sqs.get_queue_url(QueueName=name)["QueueUrl"]

def lambda_handler(event, context):
    sqs.send_message(QueueUrl=url("done"), MessageBody="before")
    try:
        time.sleep(2)
        sqs.send_message(QueueUrl=url("done"), MessageBody="after")
    except Exception:
        pass
`
  const code = `from katta.aws import boto3
import json, time
lam = boto3.client("lambda")
sqs = boto3.client("sqs")

def read(name):
    url = sqs.get_queue_url(QueueName=name)["QueueUrl"]
    got = sqs.receive_message(QueueUrl=url, MaxNumberOfMessages=10, VisibilityTimeout=0).get("Messages", [])
    return [m["Body"] for m in got]

def handle():
    out = lam.invoke(FunctionName="fn", Payload="{}")
    first = read("done")
    lam.invoke(FunctionName="fn", InvocationType="Event", Payload=json.dumps({"order": 7}))
    return [out["FunctionError"], first]

def later():
    return [read("dead"), len(read("done"))]
`
  const parts = [{ name: 'fn', kind: 'function', file: 'fn.py', timeout_seconds: 1, dead_letter: 'dead', retry_attempts: 1 },
    queuePart('bus', 'queues:\n  done: {}\n  dead: {}\n')]
  const calls = [{ module: 'app', function: 'handle' }, { advance_ms: 400000 }, { module: 'app', function: 'later' }]
  const r = await runWorld({ code, parts, calls, extraFiles: { 'fn.py': fnFile } })
  assert.ok(r.result.ok, JSON.stringify(r.result.violations))
  assert.deepStrictEqual(r.traces[0].response, ['Unhandled', ['before']])
  // Why 3 "before": the direct call, the Event's first try and its one retry; no "after" ever
  assert.deepStrictEqual(r.traces.at(-1).response, [['{"order": 7}'], 3])
})
