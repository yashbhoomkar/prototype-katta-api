// tests: the pub/sub part simulator and the reader's `topic` client (plan phase L4c, 24-FORMATS.md section 9): SNS's
// Publish with its exact reply, fan-out to queue parts with the raw body after the delivery delay, attribute filters,
// FIFO topics, push subscriptions recorded for the consumer runtime, botocore's errors, faults, the file checks with
// their lines, and determinism.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { runWorld, queuePart, topicPart, getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')

before(async () => { await getPythonRuntime() })

// Why two standard queues (one filtered), a FIFO pair and a dead-letter queue: fan-out, filters and FIFO delivery
// each need their own subscriber.
const QUEUES = `queues:
  email_q: {}
  audit_q: {}
  ledger: {type: fifo}
  events_dlq: {}
`
const TOPICS = `# events.yaml
topics:
  order_events:
    subscriptions:
      - to: email_q
        filter: {kind: [paid, shipped]}
      - to: audit_q
  ledger_events:
    type: fifo
    subscriptions:
      - to: ledger
`
const parts = (topics = TOPICS) => [queuePart('mq', QUEUES), topicPart('events', topics)]
const prelude = `from katta import topic, queue, ClientError, ParamValidationError
t = topic("order_events")
lt = topic("ledger_events")
email, audit, ledger = queue("email_q"), queue("audit_q"), queue("ledger")
def code(fn):
    try:
        fn()
        return "ok"
    except ClientError as e:
        return e.response["Error"]["Code"] + ": " + e.response["Error"]["Message"]
def bodies(qq, wait=1):
    return [m["Body"] for m in qq.receive_message(MaxNumberOfMessages=10, WaitTimeSeconds=wait).get("Messages", [])]
def attr(v):
    return {"kind": {"DataType": "String", "StringValue": v}}
`

async function respond(body, opts = {}) {
  const { trace, result } = await runWorld({ code: prelude + body, parts: parts(), ...opts })
  assert.ok(result.ok, `world refused: ${JSON.stringify(result.violations)}`)
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return { response: trace.response, trace, result }
}

// Runs `pub` in one request and `read` in a later one (after the delivery delay), returning both responses.
async function publishThenRead(body) {
  const { result } = await runWorld({ code: prelude + body, parts: parts(),
    calls: [{ module: 'app', function: 'pub' }, { module: 'app', function: 'read', advance_ms: 1000 }] })
  assert.ok(result.ok, `world refused: ${JSON.stringify(result.violations)}`)
  for (const t of result.traces) assert.strictEqual(t.error, null, JSON.stringify(t.error))
  return result.traces
}

async function fileRefusal(ps) {
  const { result } = await runWorld({ code: 'def handle():\n    return 1\n', parts: ps })
  assert.strictEqual(result.ok, false, 'expected a refusal')
  return result.violations[0]
}

// ---- publish and fan-out ----------------------------------------------------------------------------------------

// Why: a publish copies the raw body (24 Decision 6) to every matching queue subscription, visible there after the
// publish-to-delivery time from capacity.yaml (a receive right after the publish finds nothing).
test('publish: exact reply, raw body fanned out to every matching queue after the delivery delay', async () => {
  const { response: r, trace } = await respond(`
def handle():
    out = []
    pub = t.publish(Message='{"order": 1}', MessageAttributes=attr("paid"), Subject="Order paid")
    out.append(sorted(pub))
    out.append([bodies(email, 0), bodies(audit, 0)])
    out.append([bodies(email), bodies(audit)])
    return out
`)
  assert.deepStrictEqual(r[0], ['MessageId', 'ResponseMetadata'])
  assert.deepStrictEqual(r[1], [[], []])
  assert.deepStrictEqual(r[2], [['{"order": 1}'], ['{"order": 1}']])
  const hop = trace.hops.find((h) => h.operation === 'Publish')
  assert.deepStrictEqual([hop.detail.queues, hop.detail.filtered_out], [['email_q', 'audit_q'], 0])
  assert.strictEqual(loadLatencyTable().pubsub.delivery_ms, 100)
})

// Why: SNS's attribute filter (24 9.2): every key must be a String attribute with one of the listed values; a
// missing attribute or a Number attribute never matches; a subscription with no filter gets everything.
test('filters: one-of-a-list on String attributes; missing or non-String attributes do not match', async () => {
  const [trace, read] = await publishThenRead(`
def pub():
    t.publish(Message="shipped", MessageAttributes=attr("shipped"))
    t.publish(Message="refunded", MessageAttributes=attr("refunded"))
    t.publish(Message="none")
    t.publish(Message="number", MessageAttributes={"kind": {"DataType": "Number", "StringValue": "5"}})
    return 1
def read():
    return [sorted(bodies(email, 0)), sorted(bodies(audit, 0))]
`)
  assert.deepStrictEqual(read.response, [['shipped'], ['none', 'number', 'refunded', 'shipped']])
  assert.strictEqual(trace.hops.filter((h) => h.operation === 'Publish').reduce((n, h) => n + h.detail.filtered_out, 0), 3)
})

// Why: a FIFO topic keeps group order into a FIFO queue and deduplicates inside 5 minutes (24 9.2), and the FIFO-only
// parameters are refused on a standard topic and required on a FIFO one, with SNS's wording.
test('fifo topic: group order into a fifo queue, deduplication, required and refused FIFO parameters', async () => {
  const [pub, read] = await publishThenRead(`
def read():
    return bodies(ledger, 0)
def pub():
    a = lt.publish(Message="1", MessageGroupId="acct", MessageDeduplicationId="e1")
    b = lt.publish(Message="1 again", MessageGroupId="acct", MessageDeduplicationId="e1")
    lt.publish(Message="2", MessageGroupId="acct", MessageDeduplicationId="e2")
    return [a["MessageId"] == b["MessageId"], a["SequenceNumber"] == b["SequenceNumber"], len(a["SequenceNumber"]),
            None,
            code(lambda: lt.publish(Message="x", MessageDeduplicationId="e3")),
            code(lambda: lt.publish(Message="x", MessageGroupId="g")),
            code(lambda: t.publish(Message="x", MessageGroupId="g"))]
`)
  const r = pub.response
  assert.deepStrictEqual(r.slice(0, 3), [true, true, 20])
  assert.deepStrictEqual(read.response, ['1', '2'])
  assert.strictEqual(r[4], 'InvalidParameter: Invalid parameter: The MessageGroupId parameter is required for FIFO topics')
  assert.match(r[5], /^InvalidParameter: Invalid parameter: The topic should either have ContentBasedDeduplication enabled or MessageDeduplicationId provided explicitly/)
  assert.match(r[6], /^InvalidParameter: Invalid parameter: MessageGroupId Reason: The request includes MessageGroupId parameter that is not valid for this topic type/)
})

// Why: a queue's duplicate switch (L-G07) also applies to what a topic delivers into it: delivery is a send.
test('a queue switched to deliver twice gets two copies of each published message', async () => {
  const { result } = await runWorld({ code: prelude + `
def handle():
    t.publish(Message="m")
    return bodies(audit)
`, parts: parts(), calls: [{ module: 'app', function: 'handle', actions: [{ part: 'mq', action: 'deliver_twice' }] }] })
  assert.deepStrictEqual(result.traces[0].response, ['m', 'm'])
})

// ---- errors -----------------------------------------------------------------------------------------------------

// Why: each refusal of 24 9.4 with SNS's code and wording, botocore's parameter validation, and the subset's
// refusals naming what is not available.
test('errors: NotFound, empty and long messages, attribute rules, subject, parameter validation, refusals', async () => {
  const { response: r } = await respond(`
from katta import NotFoundException, InvalidParameterException, InvalidParameterValueException
def handle():
    out = []
    try:
        topic("nope").publish(Message="x")
    except NotFoundException as e:
        out.append([e.response["Error"]["Code"], e.response["Error"]["Message"], e.response["ResponseMetadata"]["HTTPStatusCode"]])
    out.append(code(lambda: t.publish(Message="")))
    out.append(code(lambda: t.publish(Message="x" * (256 * 1024 + 1))))
    many = {"a%d" % i: {"DataType": "String", "StringValue": "v"} for i in range(11)}
    out.append(code(lambda: t.publish(Message="x", MessageAttributes=many)))
    out.append(code(lambda: t.publish(Message="x", MessageAttributes={"k": {"DataType": "Text", "StringValue": "v"}})))
    out.append(code(lambda: t.publish(Message="x", MessageAttributes={"k": {"DataType": "String", "StringValue": ""}})))
    out.append(code(lambda: t.publish(Message="x", MessageAttributes={"n": {"DataType": "Number", "StringValue": "abc"}})))
    out.append(code(lambda: t.publish(Message="x", Subject="two\\nlines")))
    try:
        t.publish(Message=5)
    except ParamValidationError as e:
        out.append(str(e).splitlines()[1][:34])
    out.append(code(lambda: t.publish(Message="x", MessageStructure="json")))
    out.append(code(lambda: t.subscribe(Protocol="sqs")))
    out.append(t.publish(TopicArn=lt.arn, Message="via arn", MessageGroupId="g", MessageDeduplicationId="z")["SequenceNumber"] != "")
    return out
`)
  assert.deepStrictEqual(r[0], ['NotFound', 'Topic does not exist', 404])
  assert.strictEqual(r[1], 'InvalidParameter: Invalid parameter: Empty message')
  assert.strictEqual(r[2], 'InvalidParameter: Invalid parameter: Message too long')
  assert.strictEqual(r[3], 'ParameterValueInvalid: Number of message attributes [11] exceeds the allowed maximum [10].')
  assert.match(r[4], /^ParameterValueInvalid: The message attribute 'k' has an invalid message attribute type/)
  assert.match(r[5], /^ParameterValueInvalid: The message attribute 'k' must contain non-empty message attribute value/)
  assert.strictEqual(r[6], "ParameterValueInvalid: Could not cast message attribute 'n' value to number.")
  assert.strictEqual(r[7], 'InvalidParameter: Invalid parameter: Subject')
  assert.strictEqual(r[8], 'Invalid type for parameter Message')
  assert.match(r[9], /^InvalidParameter: Invalid parameter: MessageStructure \(per-protocol message structures/)
  assert.match(r[10], /^InvalidParameter: Invalid parameter: subscribing from code/)
  assert.strictEqual(r[11], true)
})

// Why: a killed endpoint refuses the connection; a slow one past botocore's read timeout raises ReadTimeoutError and
// nothing is delivered (the publish did not happen).
test('faults: kill gives EndpointConnectionError; slow past 60 s times out and delivers nothing', async () => {
  const { result } = await runWorld({ code: prelude + `
from katta import EndpointConnectionError, ReadTimeoutError
def pub():
    try:
        t.publish(Message="m")
        return "ok"
    except EndpointConnectionError:
        return "down"
    except ReadTimeoutError:
        return "timeout"
def read():
    return bodies(audit)
`, parts: parts(), calls: [
    { module: 'app', function: 'pub', actions: [{ part: 'events', action: 'kill' }] },
    { module: 'app', function: 'pub', actions: [{ part: 'events', action: 'restart' }, { part: 'events', action: 'slow', args: { extra_ms: 60000 } }] },
    { module: 'app', function: 'read' }] })
  assert.deepStrictEqual(result.traces.map((t) => t.response), ['down', 'timeout', []])
})

// ---- push subscriptions -----------------------------------------------------------------------------------------

// Why: a function subscription is a push the world's consumer runtime (part 2) takes and runs; this part only records
// it, due after the delivery delay. A stub part that declares `accepts_push` stands in for the function simulator.
test('push subscriptions: recorded with their message, due after the delivery delay, taken by target', async () => {
  const rt = await getPythonRuntime()
  const latency = { ...loadLatencyTable(), 'test-push-target': {} }
  const out = rt.evalTrusted(`
import json
from katta.world import World
from katta.parts.base import Part
from katta.parts.registry import register, kinds

if "test-push-target" not in kinds():
    @register("test-push-target")
    class _Fn(Part):
        accepts_push = True
        def __init__(self, name, spec, env):
            self.name = name
        def handle(self, request, ctx):
            raise ValueError("not called")
        def stats(self):
            return {}

latency = json.loads(${JSON.stringify(JSON.stringify(latency))})
topics = {"topics": {"order_events": {"subscriptions": [
    {"to": "notify_fn", "filter": {"kind": ["paid"]}, "dead_letter": {"queue": "events_dlq"}},
    {"to": "audit_q"}]}}}
queues = {"queues": {"audit_q": {}, "events_dlq": {}}}
app = "from katta import topic\\ndef handle():\\n    topic('order_events').publish(Message='hi', Subject='s', MessageAttributes={'kind': {'DataType': 'String', 'StringValue': 'paid'}})\\n    topic('order_events').publish(Message='skip')\\n    return 1\\n"
w = World(3, {"app.py": app}, parts=[{"name": "mq", "kind": "queue", "config": queues},
                                     {"name": "events", "kind": "pubsub", "config": topics},
                                     {"name": "notify_fn", "kind": "test-push-target"}], latency=latency)
res = [w.part_errors]
w.request("app", "handle")
pending = w.perform("events", "pending_push")
res.append([{k: d[k] for k in ("target", "topic", "topic_arn", "message", "subject", "subscription", "dead_letter", "group_id")} for d in pending])
res.append(w.perform("events", "deliverable"))
res.append(w.perform("events", "take_push", {"target": "notify_fn"}))
w.clock.advance(100)
taken = w.perform("events", "take_push", {"target": "notify_fn"})
res.append([len(taken), taken[0]["attributes"], taken[0]["due_ms"] <= w.clock.now_ms])
res.append(w.perform("events", "pending_push"))
w.request("app", "handle")
snap = w.perform("events", "snapshot")
res.append([snap["topics"]["order_events"], len(snap["pending_push"])])
w.perform("events", "flush")
res.append(w.perform("events", "pending_push"))
bad = World(3, {"app.py": app}, parts=[{"name": "mq", "kind": "queue", "config": queues},
                                       {"name": "events", "kind": "pubsub", "config": {"topics": {"t": {"subscriptions": [{"to": "nobody"}]}}}}],
            latency=latency)
res.append(bad.part_errors[0]["message"])
res
`)
  assert.deepStrictEqual(out[0], [])
  assert.deepStrictEqual(out[1], [{ target: 'notify_fn', topic: 'order_events', topic_arn: 'arn:aws:sns:us-east-1:000000000000:order_events',
    message: 'hi', subject: 's', subscription: 0, dead_letter: 'events_dlq', group_id: null }])
  assert.strictEqual(out[2][0].pending, 1)
  assert.strictEqual(out[2][0].due, 0)
  assert.deepStrictEqual(out[3], [])
  assert.deepStrictEqual(out[4], [1, { kind: { DataType: 'String', StringValue: 'paid' } }, true])
  assert.deepStrictEqual(out[5], [])
  // Why: the snapshot shows each topic's type, publish count and subscribers, and the pushes still waiting
  assert.deepStrictEqual(out[6], [{ type: 'standard', published: 4, subscriptions: ['notify_fn', 'audit_q'] }, 1])
  assert.deepStrictEqual(out[7], [])
  assert.strictEqual(out[8], "topic 't', subscription to 'nobody': no queue or function called 'nobody' on the canvas")
})

// ---- the file -----------------------------------------------------------------------------------------------------

// Why: a bad file names its line (24 9.5); a subscription's target is checked when the world links its parts.
test('bad file: unknown target, fifo topic to a standard queue, numeric filter, unknown field, each with its line', async () => {
  let v = await fileRefusal(parts('topics:\n  t:\n    subscriptions:\n      - to: nobody\n'))
  assert.deepStrictEqual([v.file, v.line, v.message], ['events.yaml', 4, "topic 't', subscription to 'nobody': no queue or function called 'nobody' on the canvas"])
  v = await fileRefusal(parts('topics:\n  t:\n    type: fifo\n    subscriptions:\n      - to: audit_q\n'))
  assert.deepStrictEqual([v.line, v.message], [5, "topic 't', subscription to 'audit_q': a fifo topic can only deliver to a fifo queue"])
  v = await fileRefusal(parts('topics:\n  t:\n    subscriptions:\n      - to: audit_q\n        filter:\n          price: 5\n'))
  assert.strictEqual(v.line, 6)
  assert.match(v.message, /filter 'price' must be a text value or a list of text values; numeric matches, ranges, prefix, anything-but/)
  v = await fileRefusal(parts('topics:\n  t:\n    subs: []\n'))
  assert.deepStrictEqual([v.line, v.message], [3, "topic 't': unknown setting 'subs'; known: subscriptions, type"])
  v = await fileRefusal(parts('topics:\n  t:\n    subscriptions:\n      - to: audit_q\n        dead_letter:\n          queue: nowhere\n'))
  assert.deepStrictEqual([v.line, v.message], [6, "topic 't', subscription to 'audit_q': dead-letter queue 'nowhere' is not declared in any queue file"])
})

// Why: "same seed, same trace" (plan section 5): SNS message ids come from the part's own seeded stream.
test('determinism: the same seed gives the same message ids', async () => {
  const body = `
def handle():
    return [t.publish(Message="a")["MessageId"], bodies(audit)]
`
  const a = (await respond(body, { seed: 5 })).response
  const b = (await respond(body, { seed: 5 })).response
  const c = (await respond(body, { seed: 6 })).response
  assert.deepStrictEqual(a, b)
  assert.notStrictEqual(a[0], c[0])
})
