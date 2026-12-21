// tests: the queue part simulator and the reader's `queue` client (plan phase L4c, 24-FORMATS.md section 8): boto3's
// SQS calls with their exact replies, visibility timeouts and redelivery on the simulated clock, dead-letter redrive,
// FIFO group order and deduplication, long polling, retention, the duplicate-delivery switch of L-G07, botocore's
// errors, faults, the `<name>.yaml` checks and determinism.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { runWorld, queuePart, getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')

before(async () => { await getPythonRuntime() })

// Why a standard queue with a dead-letter queue, a short-retention queue and a FIFO queue: redrive, expiry and group
// order each need their own settings.
const FILE = `# orders_q.yaml
queues:
  orders:
    type: standard
    visibility_timeout_seconds: 30
    dead_letter:
      queue: orders_dlq
      max_receive_count: 2
  orders_dlq: {}
  shortlived:
    message_retention_seconds: 60
  jobs:
    type: fifo
    content_based_deduplication: true
  plain: {}
`
const store = (text = FILE) => queuePart('orders_q', text)
const prelude = `from katta import queue, ClientError, ParamValidationError, ReadTimeoutError, EndpointConnectionError
q = queue("orders")
dlq = queue("orders_dlq")
f = queue("jobs")
p = queue("plain")
saved = {}
def code(fn):
    try:
        fn()
        return "ok"
    except ClientError as e:
        return e.response["Error"]["Code"] + ": " + e.response["Error"]["Message"]
def bodies(r):
    return [m["Body"] for m in r.get("Messages", [])]
`

// Runs `body` (reader code after the prelude) as one request and returns its response, failing on a trace error.
async function respond(body, opts = {}) {
  const { trace, result } = await runWorld({ code: prelude + body, parts: [store()], ...opts })
  assert.ok(result.ok, `world refused: ${JSON.stringify(result.violations)}`)
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return trace.response
}

// Runs several calls (clock moves and actions between them) and returns every response, failing on any trace error.
async function steps(body, calls, parts = [store()], latency) {
  const { result } = await runWorld({ code: prelude + body, parts, calls, ...(latency ? { latency } : {}) })
  assert.ok(result.ok, `world refused: ${JSON.stringify(result.violations)}`)
  for (const t of result.traces) assert.strictEqual(t.error, null, JSON.stringify(t.error))
  return { responses: result.traces.map((t) => t.response), result }
}

// Builds the parts, expects the world to refuse them, and returns the first violation.
async function fileRefusal(parts) {
  const { result } = await runWorld({ code: 'def handle():\n    return 1\n', parts })
  assert.strictEqual(result.ok, false, 'expected a refusal')
  return result.violations[0]
}

// ---- the operations ---------------------------------------------------------------------------------------------

// Why: the reply shapes are the contract the reader codes against (24 section 8.3): MD5 of the body, no "Messages"
// key on an empty receive, Attributes only when asked for, {} plus metadata on delete.
test('send, receive, delete: exact boto3 replies; no Messages key when empty; Attributes only on request', async () => {
  const r = await respond(`
def handle():
    out = []
    sent = q.send_message(MessageBody="hello")
    out.append(sorted(sent))
    out.append(sent["MD5OfMessageBody"])
    got = q.receive_message(MaxNumberOfMessages=10)
    m = got["Messages"][0]
    out.append([sorted(m), m["Body"], m["MessageId"] == sent["MessageId"], m["MD5OfBody"]])
    out.append(q.receive_message())
    out.append(q.delete_message(ReceiptHandle=m["ReceiptHandle"]))
    q.send_message(MessageBody="two")
    got = q.receive_message(AttributeNames=["ApproximateReceiveCount"], MessageAttributeNames=["All"])
    out.append(got["Messages"][0]["Attributes"])
    out.append(q.url)
    return out
`)
  assert.deepStrictEqual(r[0], ['MD5OfMessageBody', 'MessageId', 'ResponseMetadata'])
  assert.strictEqual(r[1], '5d41402abc4b2a76b9719d911017c592')
  assert.deepStrictEqual(r[2], [['Body', 'MD5OfBody', 'MessageId', 'ReceiptHandle'], 'hello', true, '5d41402abc4b2a76b9719d911017c592'])
  assert.deepStrictEqual(r[3], { ResponseMetadata: { HTTPStatusCode: 200, RetryAttempts: 0 } })
  assert.deepStrictEqual(r[4], { ResponseMetadata: { HTTPStatusCode: 200, RetryAttempts: 0 } })
  assert.deepStrictEqual(r[5], { ApproximateReceiveCount: '1' })
  assert.strictEqual(r[6], 'https://sqs.us-east-1.amazonaws.com/000000000000/orders')
})

// Why: at-least-once delivery is the point of the part (24 8.2, the base of L-G07): a message not deleted within its
// visibility timeout comes back with a new handle and a higher receive count; the old handle no longer deletes it
// (SQS: "the request succeeds, but the message will not be deleted").
test('visibility timeout: hidden for 30 s, then redelivered with a new handle; an old handle does not delete', async () => {
  const { responses: r } = await steps(`
def first():
    p.send_message(MessageBody="job")
    saved["h1"] = p.receive_message()["Messages"][0]["ReceiptHandle"]
    return bodies(p.receive_message())
def again():
    m = p.receive_message(AttributeNames=["ApproximateReceiveCount"])["Messages"][0]
    saved["h2"] = m["ReceiptHandle"]
    old = p.delete_message(ReceiptHandle=saved["h1"])
    return [m["Attributes"]["ApproximateReceiveCount"], saved["h1"] != saved["h2"], sorted(old)]
def after():
    return bodies(p.receive_message())
def gone():
    m = p.receive_message()["Messages"][0]
    p.delete_message(ReceiptHandle=m["ReceiptHandle"])
    return [m["Body"], bodies(p.receive_message())]
`, [{ module: 'app', function: 'first' },
    { module: 'app', function: 'again', advance_ms: 30000 },
    { module: 'app', function: 'after', advance_ms: 29000 },
    { module: 'app', function: 'gone', advance_ms: 2000 }])
  assert.deepStrictEqual(r[0], [])                                   // hidden while in flight
  assert.deepStrictEqual(r[1], ['2', true, ['ResponseMetadata']])    // back after 30 s, new handle; old delete is a no-op
  assert.deepStrictEqual(r[2], [])                                   // the old delete did not remove it: in flight again
  assert.deepStrictEqual(r[3], ['job', []])                          // the current handle deletes it
})

// Why: the reader extends a lease while still working and releases a message with 0 (24 8.3); the errors for a
// message no longer in flight, a deleted one and a made-up handle are SQS's own.
test('change_message_visibility: extend, release with 0, MessageNotInflight, gone message, invalid handle', async () => {
  const { responses: r } = await steps(`
def a():
    p.send_message(MessageBody="m")
    saved["h"] = p.receive_message()["Messages"][0]["ReceiptHandle"]
    return code(lambda: p.change_message_visibility(ReceiptHandle=saved["h"], VisibilityTimeout=120))
def b():
    return bodies(p.receive_message())
def c():
    return bodies(p.receive_message())
def d():
    p.send_message(MessageBody="n")
    m = p.receive_message(VisibilityTimeout=5)["Messages"][0]
    saved["h"] = m["ReceiptHandle"]
    p.change_message_visibility(ReceiptHandle=saved["h"], VisibilityTimeout=0)
    m2 = p.receive_message()["Messages"][0]
    saved["h2"] = m2["ReceiptHandle"]
    return [m2["Body"], code(lambda: p.change_message_visibility(ReceiptHandle=saved["h"], VisibilityTimeout=10))]
def e():
    out = [code(lambda: p.change_message_visibility(ReceiptHandle=saved["h2"], VisibilityTimeout=10))]
    p.delete_message(ReceiptHandle=saved["h2"])
    out.append(code(lambda: p.change_message_visibility(ReceiptHandle=saved["h2"], VisibilityTimeout=10)))
    out.append(code(lambda: p.change_message_visibility(ReceiptHandle="bogus", VisibilityTimeout=10)))
    out.append(code(lambda: p.delete_message(ReceiptHandle="bogus")))
    out.append(code(lambda: q.change_message_visibility(ReceiptHandle="x", VisibilityTimeout=43201)))
    return out
`, [{ module: 'app', function: 'a' }, { module: 'app', function: 'b', advance_ms: 60000 },
    { module: 'app', function: 'c', advance_ms: 61000 }, { module: 'app', function: 'd', advance_ms: 0 },
    { module: 'app', function: 'e', advance_ms: 31000 }])
  assert.strictEqual(r[0], 'ok')
  assert.deepStrictEqual(r[1], [])            // extended to 120 s: still hidden at 60 s
  assert.deepStrictEqual(r[2], ['m'])         // visible after 121 s
  assert.deepStrictEqual(r[3][0], 'n')        // released with 0: received again at once
  assert.match(r[3][1], /^InvalidParameterValue: Value .* for parameter ReceiptHandle is invalid\. Reason: Message does not exist/)
  assert.strictEqual(r[4][0], "MessageNotInflight: The message referred to isn't in flight.")
  assert.match(r[4][1], /^InvalidParameterValue: .*Message does not exist or is not available for visibility timeout change\./)
  assert.match(r[4][2], /^ReceiptHandleIsInvalid: The input receipt handle "bogus" is not a valid receipt handle\./)
  assert.match(r[4][3], /^ReceiptHandleIsInvalid/)
  assert.match(r[4][4], /^InvalidParameterValue: Value 43201 for parameter VisibilityTimeout is invalid/)
})

// Why: past max_receive_count receives the next receive moves the message to the dead-letter queue (24 8.2, [S101]);
// it keeps its MessageId there and the source queue no longer hands it out.
test('dead-letter redrive: after max_receive_count receives the message moves, keeping its MessageId', async () => {
  const { responses: r } = await steps(`
def send():
    saved["id"] = q.send_message(MessageBody="poison")["MessageId"]
    return bodies(q.receive_message())
def take():
    return bodies(q.receive_message())
def check():
    m = dlq.receive_message(AttributeNames=["ApproximateReceiveCount"])["Messages"][0]
    return [m["Body"], m["MessageId"] == saved["id"], m["Attributes"]["ApproximateReceiveCount"]]
`, [{ module: 'app', function: 'send' }, { module: 'app', function: 'take', advance_ms: 30000 },
    { module: 'app', function: 'take', advance_ms: 30000 }, { module: 'app', function: 'check' },
    { actions: [{ part: 'orders_q', action: 'snapshot' }] }])
  assert.deepStrictEqual(r.slice(0, 3), [['poison'], ['poison'], []])
  assert.deepStrictEqual(r[3], ['poison', true, '1'])
})

// Why: FIFO order holds per group, and a group with a message in flight hands out nothing more until it is deleted
// (24 8.2, [S99]); another group is not blocked; several of one group come back in one receive.
test('fifo: group order, a group blocks while in flight, other groups flow, sequence numbers grow', async () => {
  const r = await respond(`
def handle():
    out = []
    a1 = f.send_message(MessageBody="a1", MessageGroupId="A")
    f.send_message(MessageBody="a2", MessageGroupId="A")
    f.send_message(MessageBody="b1", MessageGroupId="B")
    a3 = f.send_message(MessageBody="a3", MessageGroupId="A")
    out.append([len(a1["SequenceNumber"]), int(a3["SequenceNumber"]) > int(a1["SequenceNumber"])])
    first = f.receive_message(MaxNumberOfMessages=1)["Messages"]
    out.append([m["Body"] for m in first])
    out.append(bodies(f.receive_message(MaxNumberOfMessages=10)))   # A is blocked: only B
    out.append(bodies(f.receive_message(MaxNumberOfMessages=10)))   # both blocked
    f.delete_message(ReceiptHandle=first[0]["ReceiptHandle"])
    out.append(bodies(f.receive_message(MaxNumberOfMessages=10)))   # A unblocked: a2, a3 together
    return out
`)
  assert.deepStrictEqual(r, [[20, true], ['a1'], ['b1'], [], ['a2', 'a3']])
})

// Why: FIFO deduplication accepts a resend inside 5 minutes with the first send's ids and never delivers it twice
// ([S100]); the content-based id is the body's SHA-256; the FIFO-only parameters have their own refusals.
test('fifo: deduplication window, content-based ids, required group id, refused per-message delay', async () => {
  const { responses: r } = await steps(`
def a():
    one = f.send_message(MessageBody="same", MessageGroupId="g")
    two = f.send_message(MessageBody="same", MessageGroupId="g")
    three = f.send_message(MessageBody="x", MessageGroupId="g", MessageDeduplicationId="d1")
    four = f.send_message(MessageBody="y", MessageGroupId="g", MessageDeduplicationId="d1")
    got = f.receive_message(MaxNumberOfMessages=10)["Messages"]
    for m in got:
        f.delete_message(ReceiptHandle=m["ReceiptHandle"])
    return [one["MessageId"] == two["MessageId"], one["SequenceNumber"] == two["SequenceNumber"],
            three["MessageId"] == four["MessageId"], [m["Body"] for m in got],
            code(lambda: f.send_message(MessageBody="z")),
            code(lambda: f.send_message(MessageBody="z", MessageGroupId="g", DelaySeconds=5)),
            code(lambda: q.send_message(MessageBody="z", MessageDeduplicationId="d")),
            code(lambda: f.send_message(MessageBody="z", MessageGroupId="bad group id"))]
def b():
    f.send_message(MessageBody="same", MessageGroupId="h")
    return f.receive_message(MaxNumberOfMessages=10)
`, [{ module: 'app', function: 'a' }, { module: 'app', function: 'b', advance_ms: 299000 },
    { module: 'app', function: 'b', advance_ms: 2000 }])
  assert.deepStrictEqual(r[0].slice(0, 4), [true, true, true, ['same', 'x']])
  assert.strictEqual(r[0][4], 'MissingParameter: The request must contain the parameter MessageGroupId.')
  assert.match(r[0][5], /^InvalidParameterValue: Value 5 for parameter DelaySeconds is invalid\. Reason: The request include parameter that is not valid for this queue type/)
  assert.match(r[0][6], /^InvalidParameterValue: Value d for parameter MessageDeduplicationId is invalid/)
  assert.match(r[0][7], /^InvalidParameterValue: Value bad group id for parameter MessageGroupId is invalid/)
  assert.ok(!('Messages' in r[1]), 'still inside the 5-minute window: not delivered again')
  assert.deepStrictEqual(r[2].Messages.map((m) => m.Body), ['same'])
})

// Why: 24 Decision 2: a short poll returns what is there; a long poll waits on the simulated clock until a message
// becomes visible or the wait ends, and that wait is the call's latency (the clock moves by it).
test('long polling waits on the simulated clock; short polling returns at once; delays hold messages back', async () => {
  const { result } = await runWorld({ code: prelude + `
def delayed():
    q.send_message(MessageBody="later", DelaySeconds=5)
    return [bodies(q.receive_message()), bodies(q.receive_message(WaitTimeSeconds=10))]
def empty():
    return bodies(q.receive_message(WaitTimeSeconds=20))
`, parts: [store()], calls: [{ module: 'app', function: 'delayed' }, { module: 'app', function: 'empty' }] })
  const [t1, t2] = result.traces
  assert.deepStrictEqual(t1.response, [[], ['later']])
  const waits = t1.hops.filter((h) => h.operation === 'ReceiveMessage').map((h) => h.detail.waited_ms)
  assert.deepStrictEqual(waits, [0, 4980])
  assert.deepStrictEqual(t2.response, [])
  assert.strictEqual(t2.hops.find((h) => h.operation === 'ReceiveMessage').detail.waited_ms, 20000)
})

// Why: retention removes a message in any state once it is older than message_retention_seconds (24 8.2, "message
// expires" test); the snapshot shows states and receive counts for assertions.
test('retention: a message older than message_retention_seconds is gone; snapshot shows states', async () => {
  const { result } = await runWorld({ code: prelude + `
s = queue("shortlived")
def a():
    s.send_message(MessageBody="old")
    s.receive_message(VisibilityTimeout=300)
    s.send_message(MessageBody="young", DelaySeconds=10)
    return 1
def b():
    s.send_message(MessageBody="new")
    return bodies(s.receive_message(MaxNumberOfMessages=10))
`, parts: [store()], calls: [{ module: 'app', function: 'a', actions: [] },
    { actions: [{ part: 'orders_q', action: 'snapshot' }] },
    { module: 'app', function: 'b', advance_ms: 60000 }] })
  const snap = result.action_results[0].result.queues.shortlived
  assert.deepStrictEqual(snap.map((m) => [m.Body, m.state, m.ReceiveCount]), [['old', 'in_flight', 1], ['young', 'delayed', 0]])
  assert.deepStrictEqual(result.traces[1].response, ['new'])
  assert.strictEqual(result.part_stats.orders_q.expired, 2)
})

// Why: L-G07 (23 section 7.1) needs every queue to deliver each message twice; the switch is set by a test action, never
// by the reader. Both copies share the MessageId, have their own handles, and deleting one leaves the other.
test('duplicate switch: every message is delivered twice; one delete leaves the other copy; fifo twins stay in order', async () => {
  const { result } = await runWorld({ code: prelude + `
def handle():
    sent = q.send_message(MessageBody="once")
    got = q.receive_message(MaxNumberOfMessages=10)["Messages"]
    q.delete_message(ReceiptHandle=got[0]["ReceiptHandle"])
    f.send_message(MessageBody="f1", MessageGroupId="g")
    f.send_message(MessageBody="f2", MessageGroupId="g")
    fifo = bodies(f.receive_message(MaxNumberOfMessages=10))
    return [len(got), got[0]["MessageId"] == got[1]["MessageId"] == sent["MessageId"],
            got[0]["ReceiptHandle"] != got[1]["ReceiptHandle"], fifo]
def later():
    return bodies(q.receive_message(MaxNumberOfMessages=10))
`, parts: [store()], calls: [
    { module: 'app', function: 'handle', actions: [{ part: 'orders_q', action: 'deliver_twice' }] },
    { module: 'app', function: 'later', advance_ms: 31000, actions: [{ part: 'orders_q', action: 'deliver_twice', args: { on: false } }] }] })
  assert.deepStrictEqual(result.action_results.map((a) => a.result), [true, false])
  assert.deepStrictEqual(result.traces[0].response, [2, true, true, ['f1', 'f1', 'f2', 'f2']])
  assert.deepStrictEqual(result.traces[1].response, ['once'])   // the undeleted copy comes back
  assert.strictEqual(result.part_stats.orders_q.duplicated, 3)
})

// Why: the "deliver queued messages" step and the consumer runtime (part 2) read what is deliverable without a hop.
test('deliverable work lists visible, in-flight and delayed counts and the next visible time per queue', async () => {
  const { result } = await runWorld({ code: prelude + `
def handle():
    q.send_message(MessageBody="a")
    q.send_message(MessageBody="b", DelaySeconds=60)
    q.receive_message()
    q.send_message(MessageBody="c")
    return 1
`, parts: [store()], calls: [{ module: 'app', function: 'handle' }, { actions: [{ part: 'orders_q', action: 'deliverable' }] }] })
  const rows = result.action_results[0].result
  const orders = rows.find((x) => x.queue === 'orders')
  assert.deepStrictEqual([orders.visible, orders.in_flight, orders.delayed], [1, 1, 1])
  assert.ok(orders.next_visible_ms > 30000 && orders.next_visible_ms < 31000)
  assert.deepStrictEqual(rows.map((x) => x.queue), ['orders', 'orders_dlq', 'shortlived', 'jobs', 'plain'])
})

// ---- errors -----------------------------------------------------------------------------------------------------

// Why: each listed error of 24 8.4 with SQS's code and wording, botocore's own parameter validation, and the subset's
// refusals naming what is not available.
test('errors: QueueDoesNotExist, size limit, bad characters, ranges, missing body, parameter validation, refusals', async () => {
  const r = await respond(`
from katta import QueueDoesNotExist, InvalidMessageContents
def pv(fn):
    try:
        fn()
        return "ok"
    except ParamValidationError as e:
        return str(e)
def handle():
    out = []
    try:
        queue("nope").send_message(MessageBody="x")
    except QueueDoesNotExist as e:
        out.append(e.response["Error"]["Code"])
    out.append(code(lambda: q.send_message(MessageBody="x" * (256 * 1024 + 1))))
    out.append(code(lambda: q.send_message(MessageBody="x" * (256 * 1024))))
    try:
        q.send_message(MessageBody="bad\\x01")
    except InvalidMessageContents as e:
        out.append(e.response["Error"]["Message"][:34])
    out.append(code(lambda: q.send_message(MessageBody="")))
    out.append(code(lambda: q.receive_message(MaxNumberOfMessages=11)))
    out.append(code(lambda: q.receive_message(WaitTimeSeconds=21)))
    out.append(code(lambda: q.send_message(MessageBody="x", DelaySeconds=901)))
    out.append(pv(lambda: q.send_message(Body="x")))
    out.append(pv(lambda: q.receive_message(MaxNumberOfMessages="3")))
    out.append(code(lambda: q.send_message(MessageBody="x", MessageAttributes={})))
    out.append(code(lambda: q.send_message_batch(Entries=[])))
    out.append(code(lambda: q.receive_message(AttributeNames=["All"])))
    out.append(q.send_message(QueueUrl=dlq.url, MessageBody="via url")["MessageId"] != "")
    out.append(bodies(dlq.receive_message()))
    out.append(code(lambda: queue("orders_q").send_message(MessageBody="x")))   # four main queues: no guess
    try:
        q.send_message("positional")
    except TypeError as e:
        out.append(str(e))
    return out
`)
  assert.strictEqual(r[0], 'QueueDoesNotExist')
  assert.strictEqual(r[1], 'InvalidParameterValue: One or more parameters are invalid. Reason: Message must be shorter than 262144 bytes.')
  assert.strictEqual(r[2], 'ok')
  assert.strictEqual(r[3], "Invalid binary character '#x1' was")
  assert.strictEqual(r[4], 'MissingParameter: The request must contain the parameter MessageBody.')
  assert.strictEqual(r[5], 'InvalidParameterValue: Value 11 for parameter MaxNumberOfMessages is invalid. Reason: Must be between 1 and 10, if provided.')
  assert.strictEqual(r[6], 'InvalidParameterValue: Value 21 for parameter WaitTimeSeconds is invalid. Reason: Must be >= 0 and <= 20, if provided.')
  assert.match(r[7], /^InvalidParameterValue: Value 901 for parameter DelaySeconds is invalid/)
  assert.match(r[8], /Unknown parameter in input: "Body"[\s\S]*Missing required parameter in input: "MessageBody"/)
  assert.match(r[9], /Invalid type for parameter MaxNumberOfMessages, value: '3'/)
  assert.strictEqual(r[10], 'UnsupportedOperation: MessageAttributes (message attributes) is not available in the simulated queue')
  assert.strictEqual(r[11], 'UnsupportedOperation: batch send (send one message at a time) is not available in the simulated queue')
  assert.match(r[12], /^UnsupportedOperation: the message attribute 'All' \(only ApproximateReceiveCount is available\)/)
  assert.deepStrictEqual(r.slice(13, 16), [true, ['via url'], 'QueueDoesNotExist: The specified queue does not exist.'])
  assert.strictEqual(r[16], 'send_message() only accepts keyword arguments.')
})

// Why: SQS answers OverLimit to a short poll once the in-flight cap is reached (24 8.4); the cap comes from
// capacity.yaml, so a test lowers it through the latency table instead of sending 120,000 messages.
test('OverLimit on a short poll at the in-flight cap; a long poll waits instead', async () => {
  const latency = loadLatencyTable()
  const small = { ...latency, queue: { ...latency.queue, in_flight_max: 2 } }
  const r = await respond(`
from katta import OverLimit
def handle():
    for i in range(3):
        q.send_message(MessageBody=str(i))
    q.receive_message(MaxNumberOfMessages=2)
    out = []
    try:
        q.receive_message()
    except OverLimit as e:
        out.append(e.response["Error"]["Code"])
    out.append(bodies(q.receive_message(WaitTimeSeconds=1)))
    return out
`, { latency: small })
  assert.deepStrictEqual(r, ['OverLimit', []])
})

// Why: a killed queue refuses the connection (EndpointConnectionError at once); data survives a restart; a slow one
// past botocore's 60 s read timeout raises ReadTimeoutError and the send does not happen (24 8.4); flush empties it.
test('faults: kill gives EndpointConnectionError, restart keeps messages, slow past 60 s times out unapplied, flush empties', async () => {
  const { result } = await runWorld({ code: prelude + `
def put(v):
    try:
        q.send_message(MessageBody=v)
        return "ok"
    except EndpointConnectionError as e:
        return str(e)
    except ReadTimeoutError as e:
        return "timeout"
def read():
    return bodies(q.receive_message(MaxNumberOfMessages=10))
`, parts: [store()], calls: [
    { module: 'app', function: 'put', args: ['one'] },
    { module: 'app', function: 'put', args: ['two'], actions: [{ part: 'orders_q', action: 'kill' }] },
    { module: 'app', function: 'put', args: ['three'], actions: [{ part: 'orders_q', action: 'restart' }, { part: 'orders_q', action: 'slow', args: { extra_ms: 60000 } }] },
    { module: 'app', function: 'read', actions: [{ part: 'orders_q', action: 'slow', args: { extra_ms: 0 } }] },
    { module: 'app', function: 'put', args: ['four'], advance_ms: 31000, actions: [] },
    { module: 'app', function: 'read', actions: [{ part: 'orders_q', action: 'flush' }] }] })
  const r = result.traces.map((t) => t.response)
  assert.deepStrictEqual(r, ['ok', 'Could not connect to the endpoint URL: "https://sqs.us-east-1.amazonaws.com/"', 'timeout', ['one'], 'ok', []])
})

// ---- the file -----------------------------------------------------------------------------------------------------

// Why: a broken file is the reader's mistake and must name its line (24 8.5); the dead-letter name is checked when the
// world links its parts, at the line of that name, and must point at a queue of the same type.
test('bad file: unknown setting, out of range, bad dead-letter target or type, content dedup on standard, each with its line', async () => {
  let v = await fileRefusal([store('queues:\n  a:\n    visibility: 30\n')])
  assert.strictEqual(v.line, 3)
  assert.match(v.message, /queue 'a': unknown setting 'visibility'/)
  v = await fileRefusal([store('queues:\n  a:\n    delay_seconds: 901\n')])
  assert.deepStrictEqual([v.line, v.message], [3, "queue 'a': delay_seconds must be a whole number from 0 to 900"])
  v = await fileRefusal([store('queues:\n  a:\n    dead_letter:\n      queue: missing\n')])
  assert.deepStrictEqual([v.file, v.line, v.message], ['orders_q.yaml', 4, "queue 'a': dead-letter queue 'missing' is not declared in any queue file"])
  v = await fileRefusal([store('queues:\n  a:\n    type: fifo\n    dead_letter:\n      queue: b\n  b: {}\n')])
  assert.deepStrictEqual([v.line, v.message], [5, "queue 'a': its dead-letter queue 'b' must also be fifo"])
  v = await fileRefusal([store('queues:\n  a:\n    content_based_deduplication: true\n')])
  assert.deepStrictEqual([v.line, v.message], [3, "queue 'a': content_based_deduplication is for fifo queues only"])
  v = await fileRefusal([store('queues:\n  "bad name!": {}\n')])
  assert.strictEqual(v.line, 2)
  v = await fileRefusal([store('queues:\n  a:\n    dead_letter:\n      queue: a\n')])
  assert.strictEqual(v.message, "queue 'a': a queue cannot be its own dead-letter queue")
  // a dead-letter queue in another queue part is found
  const other = queuePart('dead', 'queues:\n  parked: {}\n')
  const { result } = await runWorld({ code: 'def handle():\n    return 1\n', parts: [store('queues:\n  a:\n    dead_letter:\n      queue: parked\n'), other] })
  assert.ok(result.ok, JSON.stringify(result.violations))
})

// Why: no file means one standard queue named after the part (24 8.5's working default); and 24 8.3 writes
// queue("orders_q") for a file whose queues are orders and its dead-letter queue, so the part name reaches the one
// queue that is not a dead-letter queue.
test('no file: one standard queue named after the part; a part name reaches its only main queue', async () => {
  const { trace } = await runWorld({ code: `from katta import queue
def handle():
    q = queue("work")
    q.send_message(MessageBody="x")
    queue("orders_q").send_message(MessageBody="y")
    return [q.receive_message()["Messages"][0]["Body"], queue("orders").receive_message()["Messages"][0]["Body"]]
`, parts: [queuePart('work', ''), store('queues:\n  orders:\n    dead_letter:\n      queue: orders_dlq\n  orders_dlq: {}\n')] })
  assert.deepStrictEqual(trace.response, ['x', 'y'])
})

// Why: "same seed, same trace" (plan section 5): message ids and receipt handles come from the part's seeded stream.
test('determinism: the same seed gives the same ids and handles; another seed gives others', async () => {
  const body = `
def handle():
    q.send_message(MessageBody="a")
    m = q.receive_message()["Messages"][0]
    return [m["MessageId"], m["ReceiptHandle"]]
`
  const a = await respond(body, { seed: 7 })
  const b = await respond(body, { seed: 7 })
  const c = await respond(body, { seed: 8 })
  assert.deepStrictEqual(a, b)
  assert.notDeepStrictEqual(a, c)
})
