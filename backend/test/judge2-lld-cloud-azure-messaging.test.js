// tests: Azure's messaging in `katta.azure` (plan section 13): what a design is judged by must be the same through the
// facades as through the generic clients, and locks, redelivery, dead letters, order and workers must act as the
// services do. No cloud is called. Which operations exist is judge2-lld-cloud-azure.test.js.
const { test, before } = require('node:test')
const assert = require('node:assert')
const K = require('./judge2LldKit')
const { buildDesign } = require('../judge2/lld/build/build')

let runtime
before(async () => { runtime = await K.getPythonRuntime() })

// Why one queue file: a plain queue, one that dead-letters after 3, one with sessions, one with duplicate detection
const BUS = 'queues:\n  jobs: {}\n  poison: {max_delivery_count: 3}\n  orders: {sessions: true}\n  once: {duplicate_detection_seconds: 60}\n'
// Why apart for Queue Storage: the service has no dead letter, sessions or duplicate detection, so its file has none
const bus = (component) => ({ ...K.queuePart('bus', component === 'azure.queue-storage' ? 'queues:\n  jobs: {}\n' : BUS), ...(component && { component }) })
const hub = () => K.streamPart('hub', 'topics:\n  clicks: {}\n', 4)
const grid = () => K.topicPart('grid', 'topics:\n  shop:\n    subscriptions:\n      - to: jobs\n      - pull: reader\n        max_delivery_count: 2\n        dead_letter: {queue: poison}\n')
const parts = () => [bus(), hub(), grid()]

const IMPORTS = `import datetime, json, time
from katta.azure import *
`

// one request of reader code; fails the test on a world or request error
async function respond(code, opts = {}) {
  const { trace, result } = await K.runWorld({ code: IMPORTS + code, parts: parts(), ...opts })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return trace.response
}

// what a world did: each part's data and each call's part, operation name and simulated time
async function footprint(code) {
  const names = ['bus', 'hub', 'grid']
  const { result, trace } = await K.runWorld({ code, parts: parts(), calls: [{ module: 'app', function: 'handle' }, { actions: names.map((part) => ({ part, action: 'snapshot' })) }] })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return { state: result.action_results.map((a) => a.result), calls: trace.hops.map((h) => `${h.part} ${h.operation} ${h.outcome === 'ok'} ${h.end_ms - h.start_ms}`), answer: trace.response }
}

// Why: a facade that stored or priced differently would make a design pass or fail by the library it chose
const SCENARIOS = {
  'Queue Storage and queue()': [`from katta import queue
def handle():
    q = queue("jobs")
    q.send_message(MessageBody="a")
    q.send_message(MessageBody="b")
    m = q.receive_message()["Messages"][0]
    q.delete_message(ReceiptHandle=m["ReceiptHandle"])
    n = q.receive_message()["Messages"][0]
    q.change_message_visibility(ReceiptHandle=n["ReceiptHandle"], VisibilityTimeout=0)
    return n["Body"]
`, `from katta.azure import QueueClient
def handle():
    q = QueueClient.from_connection_string("x", "jobs")
    q.send_message("a")
    q.send_message("b")
    m = q.receive_message()
    q.delete_message(m)
    n = q.receive_message()
    q.update_message(n, visibility_timeout=0)
    return n.content
`],
  'Service Bus and queue()': [`from katta import queue
def handle():
    q = queue("jobs")
    q.send_message(MessageBody="a")
    q.send_message(MessageBody="b")
    m = q.receive_message()["Messages"][0]
    q.delete_message(ReceiptHandle=m["ReceiptHandle"])
    n = q.receive_message()["Messages"][0]
    q.change_message_visibility(ReceiptHandle=n["ReceiptHandle"], VisibilityTimeout=0)
    return n["Body"]
`, `from katta.azure import ServiceBusClient, ServiceBusMessage
def handle():
    c = ServiceBusClient.from_connection_string("x")
    s, r = c.get_queue_sender("jobs"), c.get_queue_receiver("jobs")
    s.send_messages(ServiceBusMessage("a"))
    s.send_messages(ServiceBusMessage("b"))
    r.complete_message(r.receive_messages()[0])
    n = r.receive_messages()[0]
    r.abandon_message(n)
    return str(n)
`],
  'Event Hubs and stream()': [`from katta import stream
def handle():
    s = stream("clicks")
    for key, value in (("u1", "a"), ("u2", "b"), ("u1", "c")):
        s.send(key=key, value=value).get()
    return 1
`, `from katta.azure import EventHubProducerClient, EventData
def handle():
    p = EventHubProducerClient("ns", "clicks", None)
    for key, value in (("u1", "a"), ("u2", "b"), ("u1", "c")):
        p.send_event(EventData(value), partition_key=key)
    return 1
`],
  'Event Grid and topic()': [`from katta import topic
import json
def handle():
    topic("shop").publish(Message=json.dumps({"specversion": "1.0", "id": "e1", "source": "s", "type": "t", "data": 1}))
    return 1
`, `from katta.azure import EventGridPublisherClient, CloudEvent
def handle():
    EventGridPublisherClient("https://shop.eastus-1.eventgrid.azure.net/api/events", None).send(CloudEvent(source="s", type="t", data=1, id="e1", time=None))
    return 1
`],
}
for (const [name, [generic, azure]] of Object.entries(SCENARIOS)) {
  test(`${name} leave the same state, calls and times`, async () => {
    const a = await footprint(generic)
    const b = await footprint(azure)
    assert.deepStrictEqual(b, a)
  })
}

// ---- double delivery and lost locks (L-G07) ----------------------------------------------------------------------

// Why: an idempotent consumer is only tested if the second delivery really comes, through the SDK's own calls
test('a doubled delivery reaches the facades, and completing removes each copy', async () => {
  const r = await respond(`
def handle():
    c = ServiceBusClient("ns", None)
    c.get_queue_sender("jobs").send_messages(ServiceBusMessage("pay", message_id="m1"))
    q = c.get_queue_receiver("jobs")
    got = q.receive_messages(max_message_count=10)
    for m in got:
        q.complete_message(m)
    EventHubProducerClient("ns", "clicks", None).send_event(EventData("click"), partition_id="0")
    seen = []
    def on_event(context, event):
        if event is None:
            context_client.close()
        else:
            seen.append(event.body_as_str())
    context_client = EventHubConsumerClient("ns", "clicks", "g", None)
    context_client.receive(on_event, partition_id="0", starting_position="-1", max_wait_time=1)
    return [[m.message_id for m in got], q.receive_messages(max_wait_time=1), seen]
`, { calls: [{ module: 'app', function: 'handle', actions: [{ part: 'bus', action: 'deliver_twice' }, { part: 'hub', action: 'deliver_twice' }] }] })
  assert.deepStrictEqual(r, [['m1', 'm1'], [], ['click', 'click']])
})

// Why: the difference from SQS: an old lock no longer completes, so work done under it happens again
test('a lock that ran out refuses every settlement and the message comes again', async () => {
  const r = await respond(`
def lost(call):
    try:
        call()
    except (MessageLockLostError, SessionLockLostError, HttpResponseError, MessageAlreadySettled) as e:
        return type(e).__name__
    return "ok"

def handle():
    c = ServiceBusClient("ns", None)
    c.get_queue_sender("jobs").send_messages(ServiceBusMessage("pay"))
    r = c.get_queue_receiver("jobs")
    first = r.receive_messages()[0]
    time.sleep(31)
    out = [lost(lambda: r.complete_message(first)), lost(lambda: r.renew_message_lock(first))]
    again = r.receive_messages()[0]
    out += [again.delivery_count, again.sequence_number == first.sequence_number]
    r.complete_message(again)
    out.append(lost(lambda: r.complete_message(again)))

    c.get_queue_sender("orders").send_messages(ServiceBusMessage("o", session_id="s1"))
    held = c.get_queue_receiver("orders", session_id="s1")
    m = held.receive_messages()[0]
    time.sleep(31)
    out.append(lost(lambda: held.complete_message(m)))

    q = QueueClient("u", "poison")
    q.send_message("x")
    old = q.receive_message(visibility_timeout=1)
    time.sleep(2)
    new = q.receive_message()
    out.append(lost(lambda: q.delete_message(old)))
    out.append(lost(lambda: q.delete_message(new)))
    return out
`)
  assert.deepStrictEqual(r, ['MessageLockLostError', 'MessageLockLostError', 1, true, 'MessageAlreadySettled', 'SessionLockLostError', 'HttpResponseError', 'ok'])
})

// ---- dead letters ------------------------------------------------------------------------------------------------

// Why: the count and the sub-queue are how a poison message is judged, whether it failed loudly or by dying
test('after the delivery count a message is in the dead-letter sub-queue, abandoned or timed out', async () => {
  const r = await respond(`
def dead(c, name):
    d = c.get_queue_receiver(name, sub_queue=ServiceBusSubQueue.DEAD_LETTER)
    got = d.receive_messages(max_message_count=10, max_wait_time=1)
    for m in got:
        d.complete_message(m)
    return [[str(m), m.dead_letter_reason] for m in got]

def handle():
    c = ServiceBusClient("ns", None)
    s, q = c.get_queue_sender("poison"), c.get_queue_receiver("poison")
    s.send_messages(ServiceBusMessage("abandoned"))
    tries = 0
    for m in iter(lambda: q.receive_messages(max_wait_time=1), []):
        tries += 1
        q.abandon_message(m[0])
    out = [tries, dead(c, "poison")]
    s.send_messages(ServiceBusMessage("crashed"))
    for i in range(3):
        q.receive_messages()
        time.sleep(31)
    out.append(dead(c, "poison"))
    c.get_queue_sender("jobs").send_messages(ServiceBusMessage("default"))
    r, tries = c.get_queue_receiver("jobs", max_wait_time=1), 0
    for m in r:
        tries += 1
        r.abandon_message(m)
    out += [tries, dead(c, "jobs")]
    return out
`)
  assert.deepStrictEqual(r, [3, [['abandoned', 'MaxDeliveryCountExceeded']], [['crashed', 'MaxDeliveryCountExceeded']], 10, [['default', 'MaxDeliveryCountExceeded']]])
})

// Why: pull delivery has its own count and dead letter
test('a released Event Grid event goes to the dead letter after its delivery count, a rejected one at once', async () => {
  const r = await respond(`
def handle():
    pub = EventGridPublisherClient("u", None, namespace_topic="shop")
    pub.send([CloudEvent(source="s", type="t", data="released"), CloudEvent(source="s", type="t", data="rejected")])
    c = EventGridConsumerClient("u", None, namespace_topic="shop", subscription="reader")
    a, b = c.receive(max_events=2)
    c.reject(lock_tokens=[b.broker_properties.lock_token])
    c.release(lock_tokens=[a.broker_properties.lock_token])
    again = c.receive()[0]
    c.release(lock_tokens=[again.broker_properties.lock_token], release_delay=ReleaseDelay.TEN_SECONDS)
    gone = c.receive(max_wait_time=10)
    late = c.acknowledge(lock_tokens=[again.broker_properties.lock_token])
    dead = [json.loads(m.content)["data"] for m in QueueClient("u", "poison").peek_messages(max_messages=5)]
    return [again.event.data, gone, len(late.failed_lock_tokens), sorted(dead)]
`)
  assert.deepStrictEqual(r, ['released', [], 1, ['rejected', 'released']])
})

// ---- order ---------------------------------------------------------------------------------------------------------

// Why: order per key is what these services promise, and what designs depend on
test('order holds within a session, also after an abandon, and within a partition key', async () => {
  const r = await respond(`
def handle():
    c = ServiceBusClient("ns", None)
    s = c.get_queue_sender("orders")
    for body, sid in (("a1", "a"), ("b1", "b"), ("a2", "a"), ("b2", "b"), ("a3", "a")):
        s.send_messages(ServiceBusMessage(body, session_id=sid))
    held = c.get_queue_receiver("orders", session_id=NEXT_AVAILABLE_SESSION)
    first = held.receive_messages()[0]
    held.abandon_message(first)
    a = [str(m) for m in held.receive_messages(max_message_count=10)]
    other = c.get_queue_receiver("orders", session_id=NEXT_AVAILABLE_SESSION)
    b = [str(m) for m in other.receive_messages(max_message_count=10)]
    p = EventHubProducerClient("ns", "clicks", None)
    for i in range(6):
        p.send_event(EventData("%s%d" % ("xy"[i % 2], i)), partition_key="xy"[i % 2])
    seen = {}
    def on_batch(context, events):
        if not events:
            client.close()
        for e in events:
            seen.setdefault(e.partition_key.decode(), []).append((context.partition_id, e.body_as_str()))
    client = EventHubConsumerClient("ns", "clicks", "g", None)
    client.receive_batch(on_batch, starting_position="-1", max_wait_time=1)
    return [str(first), held.session.session_id, a, other.session.session_id, b,
            [len({p for p, _ in seen[k]}) for k in "xy"], [[v for _, v in seen[k]] for k in "xy"]]
`)
  assert.deepStrictEqual(r, ['a1', 'a', ['a1', 'a2', 'a3'], 'b', ['b1', 'b2'], [1, 1], [['x0', 'x2', 'x4'], ['y1', 'y3', 'y5']]])
})

// Why under every schedule: peek-lock and sessions are only worth something if no interleaving shares a message
test('two receivers never hold one message, or one session', async () => {
  const code = `${IMPORTS}
def setup():
    c = ServiceBusClient("ns", None)
    c.get_queue_sender("jobs").send_messages([ServiceBusMessage("a"), ServiceBusMessage("b")])
    c.get_queue_sender("orders").send_messages(ServiceBusMessage("o", session_id="s"))

def take():
    r = ServiceBusClient("ns", None).get_queue_receiver("jobs")
    got = r.receive_messages(max_wait_time=1)
    for m in got:
        r.complete_message(m)
    return [str(m) for m in got]

def take_session():
    r = ServiceBusClient("ns", None).get_queue_receiver("orders", session_id="s")
    try:
        got = r.receive_messages(max_wait_time=1)
    except SessionCannotBeLockedError:
        return "locked"
    for m in got:
        r.complete_message(m)
    return [str(m) for m in got]
`
  for (const fn of ['take', 'take_session']) {
    const out = runtime.runRace({
      seed: 1, files: { 'app.py': code }, parts: parts(), latency: K.loadLatencyTable(),
      setup: [{ module: 'app', function: 'setup' }],
      requests: [{ module: 'app', function: fn }, { module: 'app', function: fn }],
    })
    assert.ok(out.ok, JSON.stringify(out.violations || out.error))
    assert.ok(out.schedules.length > 1)
    for (const s of out.schedules) {
      const got = s.responses.flatMap((r) => (Array.isArray(r.response) ? r.response : []))
      assert.strictEqual(new Set(got).size, got.length, `${fn} ${s.label} ${JSON.stringify(s.responses)}`)
    }
    if (fn === 'take_session') assert.ok(out.schedules.some((s) => s.responses.some((r) => r.response === 'locked')))
  }
})

// ---- duplicate detection, scheduling, buffering, filters --------------------------------------------------------

// Why: each is a promise a design may lean on instead of writing it itself
test('duplicate detection, scheduled delivery, time to live and the buffered producer follow the clock', async () => {
  const r = await respond(`
def handle():
    c = ServiceBusClient("ns", None)
    s = c.get_queue_sender("once")
    for _ in range(3):
        s.send_messages(ServiceBusMessage("x", message_id="order-1"))
    r = c.get_queue_receiver("once", receive_mode=ServiceBusReceiveMode.RECEIVE_AND_DELETE)
    out = [len(r.receive_messages(max_message_count=10))]
    s.schedule_messages(ServiceBusMessage("later"), datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(seconds=30))
    s.send_messages(ServiceBusMessage("short", time_to_live=datetime.timedelta(seconds=1)))
    time.sleep(2)
    out.append([str(m) for m in r.receive_messages(max_message_count=10, max_wait_time=1)])
    out.append([str(m) for m in r.receive_messages(max_message_count=10, max_wait_time=60)])
    sent = []
    p = EventHubProducerClient("ns", "clicks", None, buffered_mode=True, on_success=lambda e, pid: sent.append(len(e)), on_error=print)
    p.send_event(EventData("a"), partition_id="2")
    before = p.total_buffered_event_count
    time.sleep(2)
    p.send_event(EventData("b"), partition_id="2")
    out += [before, p.total_buffered_event_count, sent]
    p.close()
    return out + [p.total_buffered_event_count, sent]
`)
  assert.deepStrictEqual(r, [1, [], ['later'], 1, 1, [1, 1], 0, [1, 1]])
})

// Why: a message scheduled further ahead than its time to live must still arrive: Service Bus counts from the
// scheduled enqueue time, Queue Storage from the send
test('time to live counts from the scheduled enqueue on Service Bus, from the send on Queue Storage', async () => {
  const r = await respond(`
def handle():
    c = ServiceBusClient("ns", None)
    s, q = c.get_queue_sender("jobs"), c.get_queue_receiver("jobs")
    start = datetime.datetime.now(datetime.timezone.utc)
    later = start + datetime.timedelta(hours=1)
    s.schedule_messages(ServiceBusMessage("short", time_to_live=datetime.timedelta(minutes=10)), later)
    s.send_messages(ServiceBusMessage("unset", scheduled_enqueue_time_utc=later))
    out = [[[str(m), (m.enqueued_time_utc - start).total_seconds() // 60, m.time_to_live.total_seconds() // 60] for m in q.peek_messages(10)]]
    sq = QueueClient("u", "poison")
    sq.send_message("hidden", visibility_timeout=300, time_to_live=600)
    for _ in range(61):
        time.sleep(60)
    out.append([str(m) for m in q.receive_messages(max_message_count=10, max_wait_time=1)])
    out.append(sq.receive_message())
    return out
`)
  const [[short, unset], received, stored] = r
  assert.deepStrictEqual(short, ['short', 60, 10])
  assert.deepStrictEqual(unset.slice(0, 2), ['unset', 60])
  const plain = await respond(`
def handle():
    c = ServiceBusClient("ns", None)
    c.get_queue_sender("jobs").send_messages(ServiceBusMessage("now"))
    return c.get_queue_receiver("jobs").peek_messages()[0].time_to_live.total_seconds() // 60
`)
  assert.strictEqual(unset[2], plain, 'no time to live given: the whole retention, from the enqueue')
  assert.deepStrictEqual([received, stored], [['short', 'unset'], null])
})

// Why: the SDK waits the call's time, else the receiver's, else a minute, and then answers with nothing
test('receive_messages waits the receiver\'s max_wait_time when the call gives none', async () => {
  const r = await respond(`
def handle():
    c = ServiceBusClient("ns", None)
    out = []
    for receiver, given in ((c.get_queue_receiver("jobs", max_wait_time=5), None),
                            (c.get_queue_receiver("jobs", max_wait_time=5), 2), (c.get_queue_receiver("jobs"), None)):
        before = time.time()
        got = receiver.receive_messages(max_wait_time=given)
        out.append([len(got), round(time.time() - before)])
    return out
`)
  assert.deepStrictEqual(r, [[0, 5], [0, 2], [0, 60]])
})

// Why: a long-lived producer that sends once and never flushes still delivers at work, a moment later
test('a buffered event is sent when time passes, with no further call', async () => {
  const code = `from katta.azure import EventHubProducerClient, EventData
def handle():
    p = EventHubProducerClient("ns", "clicks", None, buffered_mode=True, on_success=print, on_error=print)
    p.send_event(EventData("a"), partition_id="0")
    return 1
`
  const { result } = await K.runWorld({ code, parts: parts(), calls: [{ module: 'app', function: 'handle' }, { advance_ms: 5000 }, { actions: [{ part: 'hub', action: 'snapshot' }] }] })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.deepStrictEqual(result.action_results[0].result.topics.clicks.partitions[0].map((e) => e.value), ['a'])
})

// ---- the consumer's place ---------------------------------------------------------------------------------------

// Why: a checkpoint is a blob write at work, and what a restarted consumer resumes from
test('a checkpoint store keeps the place in a blob container, and the next receive starts there', async () => {
  const r = await respond(`
def read():
    client = EventHubConsumerClient("ns", "clicks", "g", None, checkpoint_store=BlobCheckpointStore("u", "points"))
    got = []
    def on_event(context, event):
        if event is None:
            client.close()
        else:
            got.append(event.body_as_str())
            context.update_checkpoint(event)
    client.receive(on_event, partition_id="0", starting_position="-1", max_wait_time=1)
    return got

def handle():
    p = EventHubProducerClient("ns", "clicks", None)
    p.send_event(EventData("a"), partition_id="0")
    first = read()
    p.send_event(EventData("b"), partition_id="0")
    return [first, read(), [x.name for x in BlobServiceClient().get_container_client("points").list_blobs()]]
`, { parts: [...parts(), K.blobPart('media', 'buckets:\n  points: {}\n')] })
  assert.deepStrictEqual(r, [['a'], ['b'], ['ns/clicks/g/checkpoint/0']])
})

// ---- receives that would not return ------------------------------------------------------------------------------

// Why: a loop that hangs at work must not pass here, and the message must say what to write
test('a receive that would wait for ever says how to receive, and a loop with a break does not reach it', async () => {
  const r = await respond(`
def handle():
    c = ServiceBusClient("ns", None)
    c.get_queue_sender("jobs").send_messages(ServiceBusMessage("a"))
    q = c.get_queue_receiver("jobs")
    for m in q:
        q.complete_message(m)
        break
    out = []
    for call in (lambda: list(q), lambda: next(q),
                 lambda: EventHubConsumerClient("ns", "clicks", "g", None).receive(print)):
        try:
            call()
        except RuntimeError as e:
            out.append("def on_message" in str(e))
    return out
`)
  assert.deepStrictEqual(r, [true, true, true])
})

// ---- workers -------------------------------------------------------------------------------------------------------

const WORKER = (body) => `${body}
def on_message(msg):
    handle_it(msg)
`
// Why: at work the handler gets the SDK's object; the runtime still completes on return and redelivers on a raise
for (const [name, component, source, send, code, wanted] of [
  ['Service Bus', 'azure.service-bus', 'bus', 'ServiceBusClient("ns", None).get_queue_sender("jobs").send_messages(ServiceBusMessage("a", message_id="m", application_properties={"k": "v"}))',
    `from katta.azure import QueueClient, ServiceBusReceivedMessage
def handle_it(msg):
    if msg.delivery_count == 0:
        raise ValueError("first try fails")
    QueueClient("u", "seen").send_message("%s %s %s %d" % (str(msg), msg.message_id, msg.application_properties[b"k"], msg.delivery_count))`, 'a m b\'v\' 1'],
  ['Queue Storage', 'azure.queue-storage', 'bus', 'QueueClient("u", "jobs").send_message("a")',
    `from katta.azure import QueueClient
def handle_it(msg):
    QueueClient("u", "seen").send_message("%s %d" % (msg.content, msg.dequeue_count))`, 'a 1'],
  ['Event Hubs', 'azure.event-hubs', 'hub', 'EventHubProducerClient("ns", "clicks", None).send_event(EventData("a"), partition_key="p")',
    `from katta.azure import QueueClient, EventData
def handle_it(msg):
    QueueClient("u", "seen").send_message("%s %s" % (msg.body_as_str(), msg.partition_key.decode()))`, 'a p'],
  ['generic code on an Azure queue', 'azure.service-bus', 'bus', 'ServiceBusClient("ns", None).get_queue_sender("jobs").send_messages(ServiceBusMessage("a"))',
    `from katta import queue
def handle_it(msg):
    queue("seen").send_message(MessageBody=msg["Body"])`, 'a'],
]) {
  test(`a worker of ${name} is given ${name.startsWith('generic') ? 'the dict it always was' : 'the SDK\'s message'}`, async () => {
    const part = source === 'bus' ? bus(component) : { ...hub(), component }
    const others = source === 'bus' ? [] : [bus()]
    const { result, traces } = await K.runWorld({
      code: `${IMPORTS}def handle():\n    ${send}\n    return 1\n`,
      extraFiles: { 'w.py': WORKER(code) },
      parts: [part, ...others, K.queuePart('out', 'queues:\n  seen: {}\n'), { name: 'w', kind: 'worker', file: 'w.py', source: source === 'bus' ? { part: 'bus', queue: 'jobs' } : 'hub' }],
      calls: [{ module: 'app', function: 'handle' }, { advance_ms: 90000 }, { actions: [{ part: 'out', action: 'snapshot' }, { part: 'bus', action: 'snapshot' }] }],
    })
    assert.ok(result.ok, JSON.stringify(result.violations))
    assert.strictEqual(traces[0].error, null, JSON.stringify(traces[0].error))
    const [out, read] = result.action_results.map((a) => a.result.queues)
    assert.deepStrictEqual(out.seen.map((m) => m.Body), [wanted])
    // completed, not only handled
    if (source === 'bus') assert.deepStrictEqual(read.jobs, [])
  })
}

// ---- the design --------------------------------------------------------------------------------------------------

const APP = `from katta.azure import ServiceBusClient, EventHubProducerClient, EventGridPublisherClient, QueueClient
from katta import APIRouter

router = APIRouter()
bus_client = ServiceBusClient("ns", None)


@router.get("/x")
def get_x():
    bus_client.get_queue_sender("jobs")
    EventHubProducerClient.from_connection_string("x", eventhub_name="clicks")
    EventGridPublisherClient("https://shop.eastus-1.eventgrid.azure.net/api/events", None)
    QueueClient.from_connection_string("x", "jobs")
    return {}
`
const build = (components, arrows = ['bus', 'hub', 'grid']) => buildDesign({
  canvas: {
    parts: [{ id: 'api', kind: 'server' }, { id: 'bus', kind: 'queue', ...(components.bus && { component: components.bus }) },
      { id: 'hub', kind: 'event-stream', partitions: 4 }, { id: 'grid', kind: 'pubsub' }],
    arrows: [...arrows.map((to) => ({ from: 'api', to })), { from: 'grid', to: 'bus' }],
  },
  files: { 'api.py': APP, 'bus.yaml': BUS, 'hub.yaml': 'topics:\n  clicks: {}\n', 'grid.yaml': 'topics:\n  shop:\n    subscriptions:\n      - to: jobs\n      - pull: reader\n' },
  runtime,
  latency: K.loadLatencyTable(),
})

// Why: a queue, hub or topic a client names needs its arrow and its cloud, as a container or table does
test('messaging clients follow the arrows and the cloud of the part', async () => {
  const built = await build({})
  assert.deepStrictEqual([built.ok, built.errors, built.wiringFound], [true, [], []])
  const noArrows = await build({}, [])
  assert.deepStrictEqual(noArrows.wiringFound.map((w) => w.arrow.to).sort(), ['bus', 'bus', 'grid', 'hub'])
  const aws = await build({ bus: 'aws.sqs' })
  assert.deepStrictEqual(aws.errors.map((e) => e.line), [10, 13])
  assert.match(aws.errors[0].message, /an AWS part.*from katta import queue/s)
})

// Why: two Azure services share the queue kind, and a client of one does not reach the other at work
test('a client of the other Azure queue service is refused with the right one', async () => {
  const { trace } = await K.runWorld({ code: 'from katta.azure import QueueClient\ndef handle():\n    QueueClient("u", "jobs").send_message("a")\n', parts: [bus('azure.service-bus')] })
  assert.match(trace.error.message, /a Service Bus part: use ServiceBusClient/)
})

// Why: the judge's fault tests must reach these clients as each SDK reports them
test('a part that is down or slow gives each SDK its own error', async () => {
  const code = `${IMPORTS}
def handle():
    out = []
    for call in (lambda: QueueClient("u", "jobs").send_message("a"),
                 lambda: ServiceBusClient("ns", None).get_queue_sender("jobs").send_messages(ServiceBusMessage("a")),
                 lambda: EventHubProducerClient("ns", "clicks", None).send_event(EventData("a")),
                 lambda: EventGridPublisherClient("u", None, namespace_topic="shop").send(CloudEvent(source="s", type="t"))):
        try:
            call()
        except (AzureError, EventHubError) as e:
            out.append(type(e).__name__)
    return out
`
  const down = ['bus', 'hub', 'grid'].map((part) => ({ part, action: 'kill' }))
  const { traces } = await K.runWorld({ code, parts: parts(), calls: [{ module: 'app', function: 'handle', actions: down }] })
  assert.deepStrictEqual(traces[0].response, ['HttpResponseError', 'ServiceBusConnectionError', 'ConnectError', 'ServiceRequestError'])
})
