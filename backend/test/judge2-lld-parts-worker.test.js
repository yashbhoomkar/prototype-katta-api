// tests: the worker part simulator (plan phase L4c part 2, 24-FORMATS.md section 11, Decision part B 10): the consumer
// loop over a real queue or event stream part, driven through the reader-facing clients, so every retry, visibility,
// dead-letter and rebalance behaviour below comes from the queue and stream simulators themselves.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { getPythonRuntime, loadLatencyTable, queuePart, streamPart } = require('./judge2LldKit')

before(async () => { await getPythonRuntime() })

// Why a real World (trusted harness): the loop must make ordinary client calls (hops through World.call_part), which
// is exactly how L6 will wire it; `run` stands in for the world's tick loop (100 ms steps, as the engine's timeline).
const PRELUDE = `
from katta.world import World
from katta.clients.queue import make_queue_client
from katta.clients.stream import make_stream_client
world = World(1, {}, parts=PARTS, latency=LAT)
assert not world.part_errors, world.part_errors
P = {n: p for k in ("queue", "event-stream", "worker") for n, p in world.parts_of_kind(k)}
queue, stream = make_queue_client(world), make_stream_client(world)
w = P.get("w")
def run(ms, step=100):
    end = world.clock.now_ms + ms
    while True:
        w.tick(world.clock.now_ms)
        left = end - world.clock.now_ms
        if left <= 0:
            break
        world.clock.advance(min(step, left))
def on_queue(h, name="orders"):
    w.set_handler(h)
    w.attach_source("queue", queue(name), P["mq"])
def on_stream(h):
    w.set_handler(h)
    w.attach_source("event-stream", stream("scores"), P["ev"])
def backlog(name="orders"):
    return [[m["Body"], m["state"], m["ReceiveCount"]] for m in P["mq"].snapshot()["queues"][name]]
def committed():
    return P["ev"].snapshot()["topics"]["scores"]["groups"]["w"]["committed"]
`
// Why a dead-letter pair by default: the retry test needs it, and the others never fail three times.
const QUEUES = `queues:
  orders:
    visibility_timeout_seconds: 30
    dead_letter:
      queue: orders_dlq
      max_receive_count: 3
  orders_dlq: {}
`
const STREAM = 'topics:\n  scores:\n    retention_hours: 24\n'
const worker = (spec = {}) => ({ name: 'w', kind: 'worker', ...spec })

async function sim(code, { spec = {}, queues = QUEUES, stream = null } = {}) {
  const parts = [stream === null ? queuePart('mq', queues) : streamPart('ev', stream, 1), worker(spec)]
  const rt = await getPythonRuntime()
  const head = `import json\nLAT = json.loads(${JSON.stringify(JSON.stringify(loadLatencyTable()))})\n` +
    `PARTS = json.loads(${JSON.stringify(JSON.stringify(parts))})\n`
  return rt.evalTrusted(head + PRELUDE + code)
}

// ---- queue source ------------------------------------------------------------------------------------------------

// Why: Decision 10, return = delete; the handler gets the very dict receive_message gives (with the receive count the
// framework asks for), and the queue is empty afterwards.
test('queue: a handler that returns deletes the message; msg is the receive_message dict', async () => {
  const out = await sim(`
seen = []
def h(msg, copy):
    seen.append([msg["Body"], sorted(msg), msg["Attributes"]["ApproximateReceiveCount"], copy.index])
on_queue(h)
queue("orders").send_message(MessageBody="a")
run(1000)
st = w.stats()
[seen, backlog(), st["processed"], st["copies"][1]["in_flight"], P["mq"].stats()["deletes"]]
`)
  const keys = ['Attributes', 'Body', 'MD5OfBody', 'MessageId', 'ReceiptHandle']
  assert.deepStrictEqual(out, [[['a', keys, '1', 1]], [], 1, 0, 1])
})

// Why: raise = leave it; the queue (not the worker) brings it back after the visibility timeout with a higher receive
// count and moves it to the dead-letter queue once max_receive_count receives are used up (24 11.2 steps 3 and 4).
test('queue: a raising handler is retried with ReceiveCount rising, then dead-lettered after the limit', async () => {
  const out = await sim(`
seen = []
def h(msg, copy):
    seen.append([msg["Attributes"]["ApproximateReceiveCount"], world.clock.now_ms])
    raise ValueError("payment service said no")
on_queue(h)
queue("orders").send_message(MessageBody="poison")
run(200000)
gaps = [b[1] - a[1] for a, b in zip(seen, seen[1:])]
[[s[0] for s in seen], all(g >= 30000 for g in gaps), backlog(), backlog("orders_dlq"), w.stats()["failed"],
 P["mq"].stats()["redriven"]]
`)
  assert.deepStrictEqual(out, [['1', '2', '3'], true, [], [['poison', 'visible', 0]], 3, 1])
})

// Why: 24 11.2, a worker killed mid-message gets the message back after the timeout, not at once; the restarted copy
// is a new process (new generation, memory cleared).
test('queue: a copy killed mid-message leaves it in flight; it comes back after the visibility timeout', async () => {
  const out = await sim(`
calls = []
def h(msg, copy):
    calls.append([world.clock.now_ms, copy.generation, copy.memory.get("seen")])
    copy.memory["seen"] = True
    if len(calls) == 1:
        w.kill(copy=1)
on_queue(h)
queue("orders").send_message(MessageBody="x")
run(500)
w.restart(copy=1)
run(10000)
early = [len(calls), backlog()]
run(30000)
[early, [c[1:] for c in calls], calls[1][0] - calls[0][0] >= 30000, backlog(), w.stats()["processed"]]
`)
  assert.deepStrictEqual(out, [[1, [['x', 'in_flight', 1]]], [[0, null], [1, null]], true, [], 1])
})

// Why: L-G07, at-least-once delivery; a handler that checks "already done" in shared storage makes one effect out
// of two deliveries, and both copies are deleted (return = delete for the duplicate too).
test('queue: a duplicate delivery is harmless to an idempotent handler', async () => {
  const out = await sim(`
import json as _j
done, effects, deliveries = set(), [], []
def h(msg, copy):
    order = _j.loads(msg["Body"])
    deliveries.append(order["id"])
    if order["id"] in done:
        return
    done.add(order["id"])
    effects.append(order["id"])
on_queue(h)
P["mq"].deliver_twice(True)
queue("orders").send_message(MessageBody='{"id": 7}')
run(2000)
[deliveries, effects, backlog(), w.stats()["processed"]]
`)
  assert.deepStrictEqual(out, [[7, 7], [7], [], 2])
})

// Why: 24 11.5, batch size is MaxNumberOfMessages; one receive brings up to that many and the copy handles them one
// at a time before it asks again.
test('queue: batch_size bounds each receive; the copy handles its batch before receiving again', async () => {
  const out = await sim(`
seen = []
on_queue(lambda msg, copy: seen.append(msg["Body"]))
for b in "abcde":
    queue("orders").send_message(MessageBody=b)
run(3000)
st = P["mq"].stats()
[sorted(seen), st["receives"], st["messages_received"], w.stats()["polls"]]
`, { spec: { batch_size: 3 } })
  assert.deepStrictEqual(out, [['a', 'b', 'c', 'd', 'e'], 2, 5, 2])
})

// Why: two copies share one queue (each message to one copy at a time), they run in index order, and the same seed
// gives the same split on every run.
test('queue: two copies share the queue, in index order, deterministically', async () => {
  const code = `
seen = []
on_queue(lambda msg, copy: seen.append([msg["Body"], copy.index]))
for b in "abcd":
    queue("orders").send_message(MessageBody=b)
run(3000)
st = w.stats()["copies"]
[seen, [st[1]["processed"], st[2]["processed"]], backlog()]
`
  const a = await sim(code, { spec: { copies: 2 } })
  const b = await sim(code, { spec: { copies: 2 } })
  assert.deepStrictEqual(a, b)
  assert.deepStrictEqual(a[1], [2, 2])
  assert.deepStrictEqual(a[0].slice(0, 2).map((x) => x[1]), [1, 2])
  assert.deepStrictEqual(a[2], [])
})

// Why: 24 11.5, the handler timeout defaults to the queue's visibility timeout; a slower attempt ends without a
// delete, and the message is handled again after it becomes visible.
test('queue: a handler slower than its timeout loses the attempt; the message is handled again', async () => {
  const out = await sim(`
seen = []
def h(msg, copy):
    seen.append([msg["Attributes"]["ApproximateReceiveCount"], world.clock.now_ms])
    if len(seen) == 2:
        w.slow(0, copy=1)
on_queue(h)
w.slow(31000, copy=1)
queue("orders").send_message(MessageBody="slow")
run(70000)
st = w.stats()
[[s[0] for s in seen], seen[1][1] - seen[0][1] >= 30000, st["timed_out"], st["processed"], backlog()]
`)
  assert.deepStrictEqual(out, [['1', '2'], true, 1, 1, []])
})

// Why: the loop asks deliverable_work() first, so an empty queue (or one whose only message is still delayed) is
// never polled; the receive happens once a message becomes visible.
test('queue: no receive while deliverable_work shows nothing visible', async () => {
  const out = await sim(`
on_queue(lambda msg, copy: None)
run(10000)
idle = [P["mq"].stats()["receives"], w.stats()["polls"], w.stats()["skipped_polls"] > 0]
queue("orders").send_message(MessageBody="later", DelaySeconds=5)
run(3000)
delayed = P["mq"].stats()["receives"]
run(5000)
[idle, delayed, P["mq"].stats()["receives"], w.stats()["processed"]]
`)
  assert.deepStrictEqual(out, [[0, 0, true], 0, 1, 1])
})

// ---- stream source -----------------------------------------------------------------------------------------------

// Why: 24 11.2, crash before commit means a repeat: the dead copy's records are read again (from the committed
// offset) once the group gives its partition away, and the commit after the repeat moves the offset on.
test('stream: a copy that crashes before its commit makes the records repeat', async () => {
  const out = await sim(`
seen = []
def h(rec, copy):
    seen.append([rec.value["n"], copy.generation])
    if len(seen) == 1:
        w.kill(copy=1)
on_stream(h)
run(1000)
s = stream("scores")
s.send("k", {"n": 1})
s.send("k", {"n": 2})
run(2000)
w.restart(copy=1)
run(400000)
[seen, committed(), w.stats()["processed"]]
`, { stream: STREAM })
  assert.deepStrictEqual(out, [[[1, 0], [1, 1], [2, 1]], { 0: 2 }, 2])
})

// Why: 24 11.2, a handler slower than max_poll_interval_ms loses its partitions; the commit raises CommitFailedError
// (stream.py's group does it) and the record is handled again by the rejoined member.
test('stream: a handler slower than max_poll_interval_ms gets CommitFailedError and the record repeats', async () => {
  const out = await sim(`
seen = []
def h(rec, copy):
    seen.append(rec.value["n"])
    if len(seen) == 2:
        w.slow(0, copy=1)
on_stream(h)
run(1000)
w.slow(301000, copy=1)
stream("scores").send("k", {"n": 1})
run(320000)
st = w.stats()
[seen, st["commit_failures"], st["processed"], committed(), P["ev"].stats()["commit_failures"]]
`, { stream: STREAM })
  assert.deepStrictEqual(out, [[1, 1], 1, 2, { 0: 1 }, 1])
})

// Why: 24 11.6, a bad record blocks its partition (Kafka has no per-record retry): the loop seeks back to it, so the
// record after it waits, and order holds.
test('stream: a raising handler blocks its partition until the record succeeds; order holds', async () => {
  const out = await sim(`
seen, fails = [], [2]
def h(rec, copy):
    seen.append(rec.value["n"])
    if rec.value["n"] == 1 and fails[0]:
        fails[0] -= 1
        raise RuntimeError("bad record")
on_stream(h)
run(1000)
for n in (1, 2):
    stream("scores").send("k", {"n": n})
run(3000)
[seen, w.stats()["failed"], committed()]
`, { stream: STREAM, spec: { batch_size: 2 } })
  assert.deepStrictEqual(out, [[1, 1, 1, 2], 2, { 0: 2 }])
})

// Why: an idle stream copy joins its group once and then only keeps its membership alive; it does not poll every
// tick while nothing is visible past the committed offset.
test('stream: no polling every tick while deliverable_work shows nothing new', async () => {
  const out = await sim(`
on_stream(lambda rec, copy: None)
run(100000)
[w.stats()["polls"], P["ev"].stats()["polls"]]
`, { stream: STREAM })
  assert.deepStrictEqual(out, [1, 1])
})

// ---- settings and contract ---------------------------------------------------------------------------------------

// Why: canvas settings out of range stop the world with a clear message, and a worker answers no requests.
test('settings: copies, batch_size and handler_timeout_ms are checked; handle() is refused', async () => {
  const rt = await getPythonRuntime()
  const lat = JSON.stringify(JSON.stringify(loadLatencyTable()))
  const out = rt.evalTrusted(`
import json
from katta.world import World
from katta.parts.base import Request
LAT = json.loads(${lat})
def errs(spec):
    world = World(1, {}, parts=[{"name": "w", "kind": "worker", **spec}], latency=LAT)
    return [e["message"] for e in world.part_errors]
w = World(1, {}, parts=[{"name": "w", "kind": "worker"}], latency=LAT).parts_of_kind("worker")[0][1]
try:
    w.handle(Request("Poll"), None)
    refused = None
except ValueError as e:
    refused = str(e)
[errs({"copies": 0}), errs({"batch_size": 11}), errs({"handler_timeout_ms": "30s"}), errs({}), refused,
 [w.stats()["copies"][1]["in_flight"], len(w.copies)]]
`)
  assert.match(out[0][0], /copies must be a whole number from 1/)
  assert.match(out[1][0], /batch_size must be a whole number from 1 to 10/)
  assert.match(out[2][0], /handler_timeout_ms/)
  assert.deepStrictEqual(out[3], [])
  assert.match(out[4], /takes no requests/)
  assert.deepStrictEqual(out[5], [0, 1])
})

// Why: an idle copy of a stream reader used to need a step, and a poll, every half max_poll_interval_ms: 64 copies over
// two days of a test were about 70,000 polls, and a test with many such moves took over a minute. It must stay a
// member without polling, and read the next record.
test('event stream: idle copies stay in their group through a long advance without polling', async () => {
  const out = await sim(`
seen = []
def h(msg, copy):
    seen.append(msg.value.decode())
on_stream(h)
stream("scores").send(value=b"a")
run(1000)
before = P["ev"].stats()
idle = w.next_work_ms(world.clock.now_ms) == float("inf")
for _ in range(3):
    world.clock.advance(2 * 86400000)
    w.tick(world.clock.now_ms)
after = P["ev"].stats()
stream("scores").send(value=b"b")
run(1000)
groups = P["ev"].snapshot()["topics"]["scores"]["groups"]["w"]
[seen, idle, after["polls"] - before["polls"], P["ev"].stats()["rebalances"] - before["rebalances"], len(groups["members"])]
`, { spec: { copies: 4 }, stream: STREAM })
  assert.deepStrictEqual(out, [['a', 'b'], true, 0, 0, 4])
})

// Why: L-G07 ran for queues only, so a stream reader that acted twice on a record handed out again was never seen. The
// same records must come again at the same offsets, as after a crash before the commit.
test('event stream: told to deliver twice, every record reaches the handler twice at the same offset', async () => {
  const out = await sim(`
seen = []
def h(msg, copy):
    seen.append([msg.value.decode(), msg.offset])
on_stream(h)
P["ev"].deliver_twice()
stream("scores").send(value=b"a")
run(1000)
stream("scores").send(value=b"b")
run(1000)
[seen, committed()]
`, { stream: STREAM })
  assert.deepStrictEqual(out, [[['a', 0], ['a', 0], ['b', 1], ['b', 1]], { 0: 2 }])
})
