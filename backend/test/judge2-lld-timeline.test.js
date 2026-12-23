// tests: the World's timeline (plan phase L6 part 2, 23-LLD-JUDGE-PLAN.md section 6 "Timeline: 100 ms steps" and
// section 9 "advance the clock, deliver messages"): workers draining a queue, a raising message coming back after its
// visibility timeout and dead-lettering, a queue-triggered function, a pub/sub push with Lambda's two retries and the
// dead-letter queue, a scheduler firing on the simulated clock (exact counts, duplicate_fire), the canvas wiring
// checks, same seed -> same deliveries, and a race of two main.py sends on two server copies.
// Why hand-written reader files and a made-up endpoint: the timeline is the same for every problem; nothing here is
// any problem's design, so the tests also prove the engine knows no problem.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { getPythonRuntime, loadLatencyTable, queuePart, topicPart, sqlPart } = require('./judge2LldKit')
const { yamlConfig } = require('../judge2/lld/load/workspace')
const { paceOf } = require('../judge2/lld/engine/timeline')

before(async () => { await getPythonRuntime() })

const LATENCY = loadLatencyTable()

// Why a dead-letter pair: the retry test needs it; the other tests never fail three times.
const QUEUES = `queues:
  orders:
    visibility_timeout_seconds: 30
    dead_letter:
      queue: orders_dlq
      max_receive_count: 3
  orders_dlq: {}
`
// Why one module that only enqueues and publishes: the tests start work the way reader code would, through clients.
const APP = `from katta import queue, topic
def put(body):
    queue("orders").send_message(MessageBody=body)
    return 1
def publish(text):
    topic("order_events").publish(Message=text)
    return 1
`
const schedulerPart = (name, text) => {
  const { data, lines, errors } = yamlConfig(`${name}.yaml`, text)
  if (errors.length) throw new Error(errors[0].message)
  return { name, kind: 'scheduler', file: `${name}.yaml`, config: data, lines }
}
const put = (body) => ({ module: 'app', function: 'put', args: [body] })

// Why one wrapper: each test is one fresh world running a list of calls, as a test of the judge will.
async function run({ files, parts, calls, seed = 1, frontdoor = null }) {
  const runtime = await getPythonRuntime()
  const r = runtime.runInWorld({ seed, files: { 'app.py': APP, ...files }, parts, latency: LATENCY, calls, frontdoor })
  assert.strictEqual(r.ok, true, JSON.stringify(r.violations))
  return r
}
const hopNames = (t) => t.hops.map((h) => `${h.part}#${h.copy}:${h.operation}`)

// Why: worker.py's L6 note, the world ticks the worker every step and the worker makes the real client calls; a
// queue with three messages is drained over steps, each delivery trace shows receive, on_message on its copy, delete.
test('a worker drains a queue over steps; each delivery is a trace of receive, on_message, delete', async () => {
  const worker = `import json
def on_message(msg):
    print("got", msg["Body"])
`
  const r = await run({
    files: { 'w.py': worker },
    parts: [queuePart('mq', QUEUES), { name: 'w', kind: 'worker', file: 'w.py', source: 'mq', copies: 2 }],
    calls: [put('a'), put('b'), put('c'), { advance_ms: 1000 }, { actions: [{ part: 'mq', action: 'snapshot' }] }],
  })
  assert.strictEqual(r.part_stats.w.processed, 3)
  assert.deepStrictEqual(r.action_results[0].result.queues.orders, [])
  // Why this exact shape: copies run in index order and take one message each per step; a delete happens at the
  // attempt's finish time (handler calls plus the per-message overhead), so on the next step (worker.py)
  assert.deepStrictEqual(r.deliveries.map((d) => [d.request_id, d.start_ms, d.logs, hopNames(d)]), [
    ['d1', 100, ['got a', 'got b'], ['mq#1:ReceiveMessage', 'w#1:on_message', 'mq#1:ReceiveMessage', 'w#2:on_message']],
    ['d2', 200, ['got c'], ['mq#1:DeleteMessage', 'mq#1:ReceiveMessage', 'w#1:on_message', 'mq#1:DeleteMessage']],
    ['d3', 300, [], ['mq#1:DeleteMessage']],
  ])
  assert.deepStrictEqual(r.deliveries.flatMap((d) => d.logs), ['got a', 'got b', 'got c'])
  assert.strictEqual(r.part_stats.mq.deletes, 3)
  // Why 10 steps or more: one per 100 ms of the advance, plus one per call that ran a step
  assert.ok(r.timeline.steps >= 10)
})

// Why: 24 11.2 steps 3 and 4, raise = leave it: the queue (not the worker) brings the message back after the
// visibility timeout with a higher receive count, and moves it to the dead-letter queue after max_receive_count.
test('a raising worker message returns after the visibility timeout, then dead-letters', async () => {
  const worker = `def on_message(msg):
    print(msg["Attributes"]["ApproximateReceiveCount"])
    raise ValueError("cannot handle " + msg["Body"])
`
  const r = await run({
    files: { 'w.py': worker },
    parts: [queuePart('mq', QUEUES), { name: 'w', kind: 'worker', file: 'w.py', source: { part: 'mq', queue: 'orders' } }],
    calls: [put('bad'), { advance_ms: 100_000 }, { actions: [{ part: 'mq', action: 'snapshot' }] }],
  })
  const ran = r.deliveries.filter((d) => d.hops.some((h) => h.operation === 'on_message'))
  assert.deepStrictEqual(ran.map((d) => d.logs), [['1'], ['2'], ['3']])
  // Why about 30 s apart: the message is invisible for the visibility timeout after each receive
  const starts = ran.map((d) => d.start_ms)
  assert.ok(starts[1] - starts[0] >= 30_000 && starts[1] - starts[0] < 30_300, String(starts))
  assert.ok(starts[2] - starts[1] >= 30_000 && starts[2] - starts[1] < 30_300, String(starts))
  const handled = ran[0].hops.find((h) => h.operation === 'on_message')
  assert.strictEqual(handled.outcome, 'ValueError')
  assert.strictEqual(ran[0].error.kind, 'ValueError')
  const snap = r.action_results[0].result.queues
  assert.deepStrictEqual(snap.orders, [])
  assert.deepStrictEqual(snap.orders_dlq.map((m) => m.Body), ['bad'])
  assert.strictEqual(r.part_stats.w.failed, 3)
})

// Why: 24 12.2, Lambda's SQS event source mapping: the world receives a batch, invokes the function with the SQS
// Records event, and deletes every message of the batch when the run returns.
test('a queue-triggered function gets one Records batch and its messages are deleted', async () => {
  const fn = `def handler(event, context=None):
    print(",".join(r["body"] for r in event["Records"]))
`
  const r = await run({
    files: { 'fn.py': fn },
    parts: [queuePart('mq', QUEUES), { name: 'fn', kind: 'function', file: 'fn.py', trigger: 'queue', source: 'mq' }],
    calls: [put('a'), put('b'), put('c'), { advance_ms: 300 }, { actions: [{ part: 'mq', action: 'snapshot' }] }],
  })
  assert.strictEqual(r.deliveries.length, 1)
  const d = r.deliveries[0]
  assert.deepStrictEqual(d.logs, ['a,b,c'])
  assert.deepStrictEqual(hopNames(d), ['mq#1:ReceiveMessage', 'fn#1:SQS orders', 'mq#1:DeleteMessage',
    'mq#1:DeleteMessage', 'mq#1:DeleteMessage'])
  assert.deepStrictEqual(d.response, { outcome: 'ok', messages: 3, error: null })
  assert.deepStrictEqual(r.action_results[0].result.queues.orders, [])
  assert.strictEqual(r.part_stats.fn.invocations, 1)
})

// Why: a pub/sub push to a function is an asynchronous invoke: an error is retried twice (24 12.2), about one and
// then two minutes later, and after the last attempt the subscription's dead-letter queue gets the message.
test('pub/sub push to a function: two retries, then the dead-letter queue', async () => {
  const fn = `def handler(event, context=None):
    raise RuntimeError("down for " + event["Records"][0]["Sns"]["Message"])
`
  const topics = `topics:
  order_events:
    subscriptions:
      - to: fn
        dead_letter: { queue: orders_dlq }
`
  const r = await run({
    files: { 'fn.py': fn },
    parts: [queuePart('mq', QUEUES), topicPart('events', topics),
      { name: 'fn', kind: 'function', file: 'fn.py', trigger: 'pubsub' }],
    calls: [{ module: 'app', function: 'publish', args: ['o-1'] }, { advance_ms: 200_000 },
      { actions: [{ part: 'mq', action: 'snapshot' }] }],
  })
  const tries = r.deliveries.filter((d) => d.response && d.response.attempt)
  assert.deepStrictEqual(tries.map((d) => [d.response.attempt, d.response.outcome]), [[1, 'error'], [2, 'error'], [3, 'error']])
  assert.deepStrictEqual(tries[0].response.error, { errorMessage: 'down for o-1', errorType: 'RuntimeError' })
  const gaps = [tries[1].start_ms - tries[0].start_ms, tries[2].start_ms - tries[1].start_ms]
  // Why a margin above the wait: a retry is due one wait after the failed run ENDED, and runs at the next 100 ms step
  assert.ok(gaps[0] >= 60_000 && gaps[0] < 61_000 && gaps[1] >= 120_000 && gaps[1] < 121_000, String(gaps))
  assert.deepStrictEqual(r.action_results[0].result.queues.orders_dlq.map((m) => m.Body), ['o-1'])
  assert.strictEqual(r.timeline.push_retries, 2)
  assert.strictEqual(r.timeline.push_dead_lettered, 1)
  assert.strictEqual(r.part_stats.fn.invocations, 3)
})

// Why: 24 13.2, fires happen exactly at the scheduled minute on the simulated clock; `every: 1 minute` over five
// simulated minutes fires exactly five times (the first one interval after the start), each reported back as ok.
test('a scheduler every: 1 minute fires a function exactly 5 times in 5 simulated minutes', async () => {
  const fn = `def handler(event, context=None):
    print(event["job"])
`
  const sched = schedulerPart('cron', 'schedules:\n  tick:\n    every: 1 minute\n    target: fn\n    payload: {job: tick}\n')
  const r = await run({
    files: { 'fn.py': fn },
    parts: [sched, { name: 'fn', kind: 'function', file: 'fn.py', trigger: 'schedule' }],
    calls: [{ advance_ms: 300_000 }],
  })
  assert.deepStrictEqual(r.deliveries.map((d) => d.response.fire_id), ['tick/1/1', 'tick/2/1', 'tick/3/1', 'tick/4/1', 'tick/5/1'])
  assert.deepStrictEqual(r.deliveries.map((d) => d.start_ms), [60_000, 120_000, 180_000, 240_000, 300_000])
  assert.deepStrictEqual(hopNames(r.deliveries[0]), ['cron#1:fire tick', 'fn#1:Scheduler tick'])
  assert.deepStrictEqual(r.deliveries.map((d) => d.logs[0]), ['tick', 'tick', 'tick', 'tick', 'tick'])
  assert.strictEqual(r.part_stats.cron.succeeded, 5)
  assert.strictEqual(r.part_stats.fn.invocations, 5)
})

// Why: Decision B16, duplicate_fire delivers every fire twice with one fire_id; both reach the target, and the
// scheduler counts the second report as ignored. A failing run is retried by the scheduler's own policy and then sent
// to its dead letter queue with the payload as the body.
test('duplicate_fire: every fire runs twice, the second report is ignored; a failed run dead-letters', async () => {
  const fn = `def handler(event, context=None):
    if event.get("fail"):
        raise ValueError("no")
`
  const sched = schedulerPart('cron', `schedules:
  twice:
    every: 1 minute
    target: fn
    payload: {job: twice}
    duplicate_fire: true
  broken:
    every: 5 minutes
    target: fn
    payload: {fail: true}
    retry: {max_attempts: 1}
    dead_letter: orders_dlq
`)
  const r = await run({
    files: { 'fn.py': fn },
    parts: [queuePart('mq', QUEUES), sched, { name: 'fn', kind: 'function', file: 'fn.py', trigger: 'schedule' }],
    calls: [{ advance_ms: 300_000 }, { actions: [{ part: 'mq', action: 'snapshot' }] }],
  })
  const twice = r.deliveries.filter((d) => d.hops[0].operation === 'fire twice')
  assert.strictEqual(twice.length, 10)
  assert.deepStrictEqual(twice.slice(0, 2).map((d) => [d.response.fire_id, d.response.duplicate, d.response.scheduler]),
    [['twice/1/1', false, 'ok'], ['twice/1/1', true, 'ignored']])
  const st = r.part_stats.cron.schedules
  assert.deepStrictEqual([st.twice.fires, st.twice.duplicates, st.twice.succeeded], [5, 5, 5])
  assert.deepStrictEqual([st.broken.fires, st.broken.retries, st.broken.dead_lettered], [1, 1, 1])
  assert.deepStrictEqual(r.action_results[0].result.queues.orders_dlq.map((m) => m.Body), ['{"fail":true}'])
})

// Why: a source or target that is not on the canvas is the reader's wiring mistake, reported at load with its file
// (and the scheduler file's line), never a crash at the first step.
test('wiring: an unknown source or schedule target is a violation naming the file', async () => {
  const runtime = await getPythonRuntime()
  const r = runtime.runInWorld({
    seed: 1, latency: LATENCY,
    files: { 'w.py': 'def on_message(msg):\n    pass\n' },
    parts: [{ name: 'w', kind: 'worker', file: 'w.py', source: 'nope' },
      schedulerPart('cron', 'schedules:\n  t:\n    every: 1 minute\n    target: ghost\n')],
    calls: [],
  })
  assert.strictEqual(r.ok, false)
  const byFile = Object.fromEntries(r.violations.map((v) => [v.file, v]))
  assert.match(byFile['w.py'].message, /'w' reads from 'nope', which is not a part on the canvas/)
  assert.match(byFile['cron.yaml'].message, /schedule 't': target 'ghost' is not a function, queue or topic/)
  assert.strictEqual(byFile['cron.yaml'].line, 4)
})

// Why: plan section 5 "No randomness": the same seed gives the same deliveries, byte for byte, and "deliver queued
// messages" (`deliver: true`) runs one step without moving the clock.
test('determinism: same seed twice gives the same traces; deliver runs a step without moving the clock', async () => {
  const worker = 'def on_message(msg):\n    print(msg["MessageId"])\n'
  const spec = {
    files: { 'w.py': worker },
    parts: [queuePart('mq', QUEUES), { name: 'w', kind: 'worker', file: 'w.py', source: 'mq' }],
    calls: [put('a'), { deliver: true }, put('b'), { advance_ms: 2500 }],
    seed: 7,
  }
  const a = await run(spec)
  const b = await run(spec)
  assert.deepStrictEqual(a.deliveries, b.deliveries)
  assert.deepStrictEqual(a.traces, b.traces)
  // Why the first delivery starts where the first request ended: `deliver` ran a step at that moment
  assert.strictEqual(a.deliveries[0].start_ms, a.traces[0].end_ms)
  assert.deepStrictEqual(a.deliveries.map((d) => d.start_ms), [10, 100, 200])
  const c = await run({ ...spec, seed: 8 })
  // Why a different seed differs: message ids are drawn from the seeded streams
  assert.notDeepStrictEqual(c.deliveries.map((d) => d.logs), a.deliveries.map((d) => d.logs))
})

// Why: race.py's L6 note and plan section 4 step 7, two main.py sends at once, each on its own server copy, switched
// at every call of the reader's handler: a check-then-insert without a unique rule lets both in (an interleaving
// that matches no one-at-a-time order), and the same handler with a unique rule caught never does.
test('race on main.py: two sends on two server copies catch a check-then-insert', async () => {
  const server = (unique) => `from katta import APIRouter, BaseModel, HTTPException, UniqueViolation, sql
router = APIRouter()
db = sql("items_db")
class NewItem(BaseModel):
    name: str
@router.post("/items", status_code=201)
def add_item(body: NewItem):
    if db.execute("SELECT name FROM items WHERE name = %s", (body.name,)).fetchone() is not None:
        raise HTTPException(409, detail={"error": "taken"})
    try:
        db.execute("INSERT INTO items (name) VALUES (%s)", (body.name,))
    except UniqueViolation:
        raise HTTPException(409, detail={"error": "taken"})
    return {"name": body.name}
`
  const frontdoor = {
    endpoints: [{ title: 'Add an item', method: 'POST', path: '/items', called_by: ['user'],
      request: { body: { fields: { name: { type: 'string' } } } }, response: { status: 201 } }],
    callers: { user: { enter: 'item_server' } }, caller_names: { user: 'User' },
  }
  const race = async (unique) => (await getPythonRuntime()).runRace({
    seed: 1, latency: LATENCY, frontdoor,
    files: { 'item_server.py': server(unique) },
    parts: [{ name: 'item_server', kind: 'server', copies: 2, file: 'item_server.py' },
      sqlPart('items_db', `CREATE TABLE items (name VARCHAR(64) NOT NULL${unique ? ' UNIQUE' : ''});`)],
    requests: [{ send: { method: 'POST', path: '/items', body: { name: 'x' } } },
      { send: { method: 'POST', path: '/items', body: { name: 'x' } } }],
  })
  const loose = await race(false)
  assert.strictEqual(loose.ok, true, JSON.stringify(loose))
  assert.deepStrictEqual(loose.counts, { serial: 2, single: 2, double: 2, capped: false })
  const [serialAB] = loose.schedules
  assert.deepStrictEqual(serialAB.responses.map((x) => x.response.status_code), [201, 409])
  // Why copies 1 and 2: each racing send stays on its own copy
  assert.deepStrictEqual(serialAB.traces.map((t) => t.hops[1].part + '#' + t.hops[1].copy), ['item_server#1', 'item_server#2'])
  const caught = loose.schedules.filter((s) => s.matches_serial === null)
  assert.ok(caught.length > 0)
  assert.deepStrictEqual(caught[0].responses.map((x) => x.response.status_code), [201, 201])
  assert.strictEqual(caught[0].tables.items_db.items.length, 2)
  assert.ok(loose.schedules.every((s) => s.diverged === null))
  const strict = await race(true)
  assert.strictEqual(strict.ok, true, JSON.stringify(strict))
  assert.ok(strict.schedules.every((s) => s.matches_serial !== null && s.diverged === null))
})

// ---- PR #167 review findings ----------------------------------------------------------------------------------------

// Why: review finding 5, a schedule's target and another's dead letter may share a name (a function and a queue both
// called `jobs`); each must resolve as its own field asks, whatever order the schedules come in.
test('scheduler wiring: a target and a dead letter with one name resolve apart; a dead letter must be a queue', async () => {
  const fn = 'def handler(event, context=None):\n    print(event["job"])\n'
  const jobsQueue = 'queues:\n  jobs: {}\n'
  const sched = schedulerPart('cron', `schedules:
  first:
    every: 1 minute
    target: fn
    payload: {job: first}
    dead_letter: jobs
  second:
    every: 1 minute
    target: jobs
    payload: {job: second}
`)
  const r = await run({
    files: { 'fn.py': fn, 'jobs.py': fn },
    parts: [queuePart('mq', jobsQueue), sched, { name: 'fn', kind: 'function', file: 'fn.py', trigger: 'schedule' },
      { name: 'jobs', kind: 'function', file: 'jobs.py', trigger: 'schedule' }],
    calls: [{ advance_ms: 60_000 }, { actions: [{ part: 'mq', action: 'snapshot' }] }],
  })
  assert.strictEqual(r.part_stats.jobs.invocations, 1)
  assert.deepStrictEqual(r.action_results[0].result.queues.jobs, [])
  const runtime = await getPythonRuntime()
  const bad = runtime.runInWorld({
    seed: 1, latency: LATENCY, files: { 'fn.py': fn }, calls: [],
    parts: [schedulerPart('cron', 'schedules:\n  a:\n    every: 1 minute\n    target: fn\n  b:\n    every: 1 minute\n    target: fn\n    dead_letter: fn\n'),
      { name: 'fn', kind: 'function', file: 'fn.py', trigger: 'schedule' }],
  })
  assert.strictEqual(bad.ok, false)
  assert.match(bad.violations[0].message, /schedule 'b': dead_letter 'fn' is not a queue on the canvas/)
  assert.strictEqual(bad.violations[0].line, 8)
})

// Why: review finding 6, a push waiting for a down function is not an attempt: no delivery trace, no count, until
// the function can run again; then one real attempt runs and is recorded.
test('pub/sub push to a down function waits without traces, then runs once it is back', async () => {
  const fn = 'def handler(event, context=None):\n    print(event["Records"][0]["Sns"]["Message"])\n'
  const topics = 'topics:\n  order_events:\n    subscriptions:\n      - to: fn\n'
  const r = await run({
    files: { 'fn.py': fn },
    parts: [topicPart('events', topics), { name: 'fn', kind: 'function', file: 'fn.py', trigger: 'pubsub' }],
    calls: [{ actions: [{ part: 'fn', action: 'kill' }] }, { module: 'app', function: 'publish', args: ['o-1'] },
      { advance_ms: 1000 }, { actions: [{ part: 'fn', action: 'restart' }] }, { advance_ms: 200 }],
  })
  assert.deepStrictEqual(r.deliveries.map((d) => [d.response.attempt, d.response.outcome, d.logs]), [[1, 'ok', ['o-1']]])
  assert.ok(r.deliveries[0].start_ms >= 1000, String(r.deliveries[0].start_ms))
  assert.deepStrictEqual([r.timeline.pushes, r.timeline.pending_pushes], [1, 0])
})

// Why by hand: the pace is plain arithmetic on the pool's room, which a world would only hide.
const paceWith = (row) => paceOf({ parts: new Map([['db', { model: { pool: () => 'write' } }]]) },
  { capacity: 1000, calls: [{ part: 'db', operation: 'INSERT', count: 2, ...row }] },
  [{ part: 'db', pool: 'write', capacity: 900, live: 300 }])

// Why: the pool's load is in units, so a reader of large statements gets through fewer messages than its call count says
test('a queue reader of large statements drains at the units the pool has left', () => {
  assert.strictEqual(paceWith({ units: 10 }), 30)
})

test('a queue reader of one-row statements keeps its pace', () => {
  assert.strictEqual(paceWith({}), 300)
})
