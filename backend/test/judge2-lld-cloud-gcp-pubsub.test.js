// tests: `katta.gcp` Pub/Sub (plan section 13): the official list's operations, batching, ordering keys, ack deadlines,
// dead-letter topics, seek and snapshots, streaming pull in a request and a worker's on_message. No cloud is called.
const { test, before } = require('node:test')
const assert = require('node:assert')
const K = require('./judge2LldKit')
const { officialList, coverage } = require('./judge2LldCloudKit')
const { buildDesign } = require('../judge2/lld/build/build')

let runtime
before(async () => { runtime = await K.getPythonRuntime() })

const TOPICS = `topics:
  orders:
    subscriptions:
      - pull: billing
      - pull: ordered
        message_ordering: true
      - pull: flaky
        dead_letter: {topic: dead}
        max_delivery_count: 5
      - pull: keep
        retain_acked_messages: true
      - to: mail_q
  dead:
    subscriptions:
      - pull: failed
`
const QUEUE = 'queues:\n  mail_q: {}\n'
const parts = () => [K.topicPart('events', TOPICS), K.queuePart('mail', QUEUE)]

async function respond(code, opts = {}) {
  const { trace, result } = await K.runWorld({ code, parts: parts(), ...opts })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return trace.response
}

const ELSEWHERE = ['PublisherClient.resume_publish', 'PublisherClient.stop', 'SubscriberClient.create_snapshot', 'SubscriberClient.delete_snapshot']

// Why: the official list is what a finished service must offer
test('every listed Pub/Sub operation exists, takes its parameters, or says where to set it', async () => {
  coverage(runtime, { cloud: 'gcp', library: 'katta.gcp', file: 'from katta.gcp import pubsub_v1', parts: parts(), finished: ['gcp.pubsub'], elsewhere: ELSEWHERE, prelude: `
pubsub = names["pubsub_v1"]
def find(service, cls):
    return getattr(pubsub, cls)
def make(service, cls):
    return getattr(pubsub, cls)()
ERROR = names["exceptions"].GoogleAPICallError
` })
})

const PRELUDE = `from katta.gcp import pubsub_v1, exceptions, TimeoutError, timestamp_pb2, futures
import time
from datetime import datetime, timezone

PROJECT = "p"

def refused(cls, fn):
    try:
        fn()
    except cls as e:
        return e
    raise AssertionError("not refused")

def take(subscriber, name, n=10):
    path = subscriber.subscription_path(PROJECT, name)
    got = subscriber.pull(request={"subscription": path, "max_messages": n}).received_messages
    return path, got

def texts(got):
    return [m.message.data.decode() for m in got]

def handle():
    publisher = pubsub_v1.PublisherClient()
    subscriber = pubsub_v1.SubscriberClient()
    topic = publisher.topic_path(PROJECT, "orders")
`

const CALLS = {
  'PublisherClient.publish': 'f = publisher.publish(topic, b"one", kind="a"); assert f.result() and f.done()',
  'PublisherClient.ensure_cleanup_and_commit_timer_runs': 'publisher.ensure_cleanup_and_commit_timer_runs()',
  'SubscriberClient.pull': 'path, got = take(subscriber, "billing"); assert texts(got) == ["one"] and got[0].message.attributes == {"kind": "a"} and got[0].message.publish_time.year == 2026 and got[0].delivery_attempt == 0',
  'SubscriberClient.modify_ack_deadline': 'subscriber.modify_ack_deadline(request={"subscription": path, "ack_ids": [got[0].ack_id], "ack_deadline_seconds": 0}); path, got = take(subscriber, "billing"); assert texts(got) == ["one"]',
  'SubscriberClient.acknowledge': 'subscriber.acknowledge(subscription=path, ack_ids=[got[0].ack_id]); assert take(subscriber, "billing")[1] == []',
  'SubscriberClient.subscribe': 'seen = []\n    def cb(m):\n        seen.append(m.data)\n        m.ack()\n    future = subscriber.subscribe(subscriber.subscription_path(PROJECT, "keep"), callback=cb)\n    refused(TimeoutError, lambda: future.result(timeout=3))\n    future.cancel()\n    assert future.result() is None and seen == [b"one"]',
  'SubscriberClient.streaming_pull': 'refused(exceptions.MethodNotImplemented, lambda: subscriber.streaming_pull([]))',
  'SubscriberClient.seek': 'subscriber.seek(request={"subscription": subscriber.subscription_path(PROJECT, "keep"), "time": datetime(2026, 1, 1, tzinfo=timezone.utc)})\n    assert texts(take(subscriber, "keep")[1]) == ["one"]',
  'SubscriberClient.get_snapshot': 'snap = subscriber.snapshot_path(PROJECT, "s1"); subscriber.create_snapshot(name=snap, subscription=subscriber.subscription_path(PROJECT, "ordered"))\n    assert subscriber.get_snapshot(snapshot=snap).topic == topic',
  'SubscriberClient.list_snapshots': 'assert [s.name for s in subscriber.list_snapshots(project="projects/p")] == [snap]',
  'PublisherClient.list_topic_snapshots': 'assert list(publisher.list_topic_snapshots(topic=topic)) == [snap]',
}

// Why: the signature check cannot see a method that crashes
test('every run-time Pub/Sub operation runs', async () => {
  const wanted = officialList('gcp')['gcp.pubsub'].operations.filter((o) => o.use === 'run-time').map((o) => o.name)
  assert.deepStrictEqual(Object.keys(CALLS).sort(), wanted.sort())
  await respond(`${PRELUDE}${Object.values(CALLS).map((line) => `    ${line}\n`).join('')}    return "ok"\n`)
})

// Why: a part call per real request is what the meter prices
test('publish batches: one request per batch, at the size limit, after the latency, or when the request left', async () => {
  const code = `from katta.gcp import pubsub_v1, futures
def handle():
    publisher = pubsub_v1.PublisherClient(batch_settings=pubsub_v1.types.BatchSettings(max_messages=2, max_latency=0.05))
    topic = publisher.topic_path("p", "orders")
    waits = [publisher.publish(topic, str(i).encode()) for i in range(5)]
    done = [f.done() for f in waits]
    futures.wait(waits)
    publisher.publish(topic, b"left behind")
    return done
`
  const { trace, result, traces } = await K.runWorld({ code, parts: parts(), calls: [{ module: 'app', function: 'handle' }, { advance_ms: 1000 }, { actions: [{ part: 'events', action: 'snapshot' }] }] })
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  assert.deepStrictEqual(trace.response, [true, true, true, true, false])
  assert.deepStrictEqual(trace.hops.filter((h) => h.part === 'events').map((h) => h.detail.messages), [2, 2, 1])
  assert.strictEqual(result.action_results[0].result.topics.orders.published, 6)
  assert.ok(traces.length >= 1)
})

// Why: these are the delivery rules a design is judged on
test('messages: bytes and attributes checked, ordering keys kept in order, dead letters, leases', async () => {
  await respond(`${PRELUDE}    refused(TypeError, lambda: publisher.publish(topic, "text"))
    refused(TypeError, lambda: publisher.publish(topic, b"x", n=1))
    refused(ValueError, lambda: publisher.publish(topic, b"x", ordering_key="k"))
    refused(exceptions.InvalidArgument, lambda: publisher.publish(topic, b"").result())
    refused(exceptions.NotFound, lambda: publisher.publish(publisher.topic_path(PROJECT, "nope"), b"x").result())
    refused(exceptions.NotFound, lambda: take(subscriber, "nope"))
    refused(exceptions.AlreadyExists, lambda: publisher.create_topic(request={"name": topic}))
    publisher = pubsub_v1.PublisherClient(publisher_options=pubsub_v1.types.PublisherOptions(enable_message_ordering=True))
    for text in ("a1", "a2", "b1"):
        publisher.publish(topic, text.encode(), ordering_key=text[0]).result()
    path, first = take(subscriber, "ordered", 1)
    assert texts(first) == ["a1"] and first[0].message.ordering_key == "a"
    second = take(subscriber, "ordered", 5)[1]
    assert texts(second) == ["b1"], texts(second)
    subscriber.acknowledge(subscription=path, ack_ids=[first[0].ack_id])
    assert texts(take(subscriber, "ordered")[1]) == ["a2"]
    attempts = []
    for _ in range(6):
        fpath, got = take(subscriber, "flaky", 1)
        attempts.append(got[0].delivery_attempt)
        subscriber.modify_ack_deadline(subscription=fpath, ack_ids=[got[0].ack_id], ack_deadline_seconds=0)
    assert attempts == [1, 2, 3, 4, 5, 1], attempts
    dead = take(subscriber, "failed")[1]
    assert dead and dead[0].message.attributes["CloudPubSubDeadLetterSourceSubscription"] == "flaky"
    _, held = take(subscriber, "billing", 1)
    assert texts(held) == ["a1"]
    time.sleep(11)
    assert "a1" in texts(take(subscriber, "billing", 10)[1])
    return "ok"
`)
})

// Why: replay is how a design recovers from a bad consumer
test('seek: a snapshot brings acknowledged messages back; a time acknowledges what came before', async () => {
  await respond(`${PRELUDE}    publisher.publish(topic, b"old").result()
    path = subscriber.subscription_path(PROJECT, "billing")
    snap = subscriber.snapshot_path(PROJECT, "s")
    subscriber.create_snapshot(request={"name": snap, "subscription": path})
    publisher.publish(topic, b"new").result()
    got = take(subscriber, "billing")[1]
    subscriber.acknowledge(subscription=path, ack_ids=[m.ack_id for m in got])
    subscriber.seek(request={"subscription": path, "snapshot": snap})
    got = take(subscriber, "billing")[1]
    assert sorted(texts(got)) == ["new", "old"], texts(got)
    stamp = timestamp_pb2.Timestamp()
    time.sleep(20)
    stamp.GetCurrentTime()
    subscriber.seek(request={"subscription": path, "time": stamp})
    assert take(subscriber, "billing")[1] == []
    subscriber.delete_snapshot(snapshot=snap)
    refused(exceptions.NotFound, lambda: subscriber.get_snapshot(snapshot=snap))
    return "ok"
`)
})

// Why: a snapshot may be replayed on any subscription of its topic, each through its own filter
test('seek to another subscription\'s snapshot brings what was published after it, through this one\'s filter', async () => {
  const topics = `topics:
  orders:
    subscriptions:
      - pull: billing
      - pull: audit
      - pull: paid
        filter: {kind: paid}
`
  const code = `from katta import topic as plain_topic
${PRELUDE}    def all_of(name):
        path, got = take(subscriber, name)
        if got:
            subscriber.acknowledge(subscription=path, ack_ids=[m.ack_id for m in got])
        return sorted(texts(got))
    publisher.publish(topic, b"old", kind="paid").result()
    publisher.publish(topic, b"other", kind="free").result()
    snap = subscriber.snapshot_path(PROJECT, "s")
    subscriber.create_snapshot(name=snap, subscription=subscriber.subscription_path(PROJECT, "billing"))
    publisher.publish(topic, b"new", kind="paid").result()
    publisher.publish(topic, b"later", kind="free").result()
    plain_topic("orders").publish(Message="plain", MessageAttributes={"kind": {"DataType": "String", "StringValue": "paid"}})
    found = []
    for name in ("billing", "audit", "paid"):
        all_of(name)
        subscriber.seek(request={"subscription": subscriber.subscription_path(PROJECT, name), "snapshot": snap})
        found.append(all_of(name))
    return found
`
  const { trace } = await K.runWorld({ code, parts: [K.topicPart('events', topics)] })
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  const all = ['later', 'new', 'old', 'other', 'plain']
  assert.deepStrictEqual(trace.response, [all, all, ['new', 'old', 'plain']])
})

// Why: retention starts with the subscription, not with the first call this library makes
test('a retaining subscription keeps what was published before this library was first used', async () => {
  const topics = `topics:
  orders:
    subscriptions:
      - pull: billing
        retain_acked_messages: true
`
  const code = `from katta import topic as plain_topic
${PRELUDE}    plain_topic("orders").publish(Message="early")
    path, got = take(subscriber, "billing")
    subscriber.acknowledge(subscription=path, ack_ids=[m.ack_id for m in got])
    subscriber.seek(request={"subscription": path, "time": datetime(2000, 1, 1, tzinfo=timezone.utc)})
    return texts(take(subscriber, "billing")[1])
`
  const { trace } = await K.runWorld({ code: `from datetime import datetime, timezone\n${code}`, parts: [K.topicPart('events', topics)] })
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  assert.deepStrictEqual(trace.response, ['early'])
})

// Why: the SDK nacks for the callback, and a generic reader behind the topic must see the same text
test('a callback that raises nacks its message; the queue behind the topic gets the text', async () => {
  await respond(`${PRELUDE}    publisher.publish(topic, b"hi", who="x").result()
    calls = []
    def cb(message):
        calls.append(message.data)
        if len(calls) == 1:
            raise KeyError("first")
        message.ack()
    path = subscriber.subscription_path(PROJECT, "billing")
    with subscriber:
        refused(TimeoutError, lambda: subscriber.subscribe(path, callback=cb).result(timeout=1))
    assert calls == [b"hi", b"hi"], calls
    from katta import queue
    assert queue("mail_q").receive_message(WaitTimeSeconds=5)["Messages"][0]["Body"] == "hi"
    return "ok"
`)
})

// a server publishes, a worker reads the subscription with on_message
const PRODUCER = `from katta.gcp import pubsub_v1
from katta import APIRouter

router = APIRouter()
publisher = pubsub_v1.PublisherClient()
TOPIC = publisher.topic_path("p", "orders")


@router.post("/x")
def post_x():
    for text in (b"ok", b"skip", b"boom"):
        publisher.publish(TOPIC, text).result()
    return {}
`
const WORKER = `from katta.gcp import pubsub_v1
from katta import kv


def on_message(message):
    seen = kv("seen")
    n = seen.get_item(Key={"id": message.data.decode()}).get("Item", {}).get("n", 0) + 1
    seen.put_item(Item={"id": message.data.decode(), "n": n})
    if message.data == b"boom" and n < 3:
        raise ValueError("again")
    if message.data != b"skip":
        message.ack()
`
const design = (source, component = 'gcp.pubsub', arrows = [['api', 'events'], ['events', 'work'], ['work', 'store'], ['events', 'mail']]) => ({
  parts: [K.topicPart('events', TOPICS), K.queuePart('mail', QUEUE), K.kvPart('store', 'tables:\n  seen:\n    partition_key: {name: id, type: S}\n'), { name: 'work', kind: 'worker', file: 'work.py', source }],
  component,
  arrows,
})

// Why: only ack removes a message, unlike the other queue readers of the judge
test('a worker reads a subscription: ack removes, a raise redelivers at once, no ack keeps it leased', async () => {
  const d = design({ part: 'events', subscription: 'billing' })
  const result = runtime.runInWorld({
    seed: 1, files: { 'app.py': 'from katta.gcp import pubsub_v1\ndef handle():\n    p = pubsub_v1.PublisherClient()\n    for t in (b"ok", b"skip", b"boom"):\n        p.publish(p.topic_path("p", "orders"), t).result()\n', 'work.py': WORKER },
    parts: d.parts, latency: K.loadLatencyTable(),
    calls: [{ module: 'app', function: 'handle' }, { advance_ms: 60000 }, { actions: [{ part: 'store', action: 'snapshot' }] }],
  })
  assert.ok(result.ok, JSON.stringify(result.violations))
  const counts = Object.fromEntries(result.action_results[0].result.tables.seen.map((r) => [r.id, r.n]))
  assert.deepStrictEqual(counts, { ok: 1, skip: 1, boom: 3 })
  // the leased, unacknowledged one comes back after the hour the SDK holds it
  const later = runtime.runInWorld({
    seed: 1, files: { 'app.py': 'from katta.gcp import pubsub_v1\ndef handle():\n    p = pubsub_v1.PublisherClient()\n    p.publish(p.topic_path("p", "orders"), b"skip").result()\n', 'work.py': WORKER },
    parts: d.parts, latency: K.loadLatencyTable(),
    calls: [{ module: 'app', function: 'handle' }, { advance_ms: 3 * 3600000 }, { actions: [{ part: 'store', action: 'snapshot' }] }],
  })
  assert.ok(later.action_results[0].result.tables.seen[0].n >= 3, JSON.stringify(later.action_results[0].result))
})

// Why: a worker fed by a subscription is new to the wiring check
test('the design builds with arrows from publisher to topic and from topic to worker, and names them', async () => {
  const build = (arrows) => buildDesign({
    canvas: {
      parts: [{ id: 'api', kind: 'server' }, { id: 'events', kind: 'pubsub', component: 'gcp.pubsub' }, { id: 'mail', kind: 'queue' }, { id: 'store', kind: 'key-value-store' }, { id: 'work', kind: 'worker', settings: { source: { part: 'events', subscription: 'billing' } } }],
      arrows: arrows.map(([from, to]) => ({ from, to })),
    },
    files: { 'api.py': PRODUCER, 'work.py': WORKER, 'events.yaml': TOPICS, 'mail.yaml': QUEUE, 'store.yaml': 'tables:\n  seen:\n    partition_key: {name: id, type: S}\n' },
    runtime,
    latency: K.loadLatencyTable(),
  })
  const good = await build([['api', 'events'], ['events', 'work'], ['work', 'store'], ['events', 'mail']])
  assert.deepStrictEqual([good.ok, good.errors, good.wiringFound], [true, [], []])
  const missing = await build([['events', 'mail']])
  assert.deepStrictEqual(missing.wiringFound.map((w) => w.arrow).sort((a, b) => a.from.localeCompare(b.from)), [{ from: 'api', to: 'events' }, { from: 'events', to: 'work' }, { from: 'work', to: 'store' }])
})

// Why: names written as resource paths must be checked like client calls
test('publishing and pulling on an unknown cloud part, and topic paths in text, are checked', async () => {
  const build = (component, code) => buildDesign({
    canvas: { parts: [{ id: 'api', kind: 'server' }, { id: 'events', kind: 'pubsub', component }, { id: 'mail', kind: 'queue' }], arrows: [{ from: 'events', to: 'mail' }, ...(component === 'gcp.pubsub' ? [] : [{ from: 'api', to: 'events' }])] },
    files: { 'api.py': code, 'events.yaml': 'topics:\n  orders:\n    subscriptions:\n      - to: mail_q\n', 'mail.yaml': QUEUE }, runtime, latency: K.loadLatencyTable(),
  })
  const literal = 'from katta.gcp import pubsub_v1\nfrom katta import APIRouter\nrouter = APIRouter()\np = pubsub_v1.PublisherClient()\n\n\n@router.post("/x")\ndef x():\n    p.publish("projects/p/topics/orders", b"x")\n    return {}\n'
  assert.deepStrictEqual((await build('gcp.pubsub', literal)).wiringFound.map((w) => w.arrow), [{ from: 'api', to: 'events' }])
  const wrong = await build('aws.sns', literal)
  assert.strictEqual(wrong.ok, false)
  assert.match(wrong.errors[0].message, /topic 'orders' is in events, an AWS part.*from katta import topic/s)
})
