// tests: honest designs and descriptions the judge once rejected or misjudged (the paste bin and ticket booking
// pilots): work billed to the request that queued it, one price per cache, shards and server groups sharing the load,
// stream readers, late copies, and the drawings that must pass both judges. Each fails without its fix.
const { test, before } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const { getPythonRuntime, loadLatencyTable, queuePart, topicPart, streamPart, kvPart } = require('./judge2LldKit')
const { loadDesigns } = require('../judge2/lld/calibrate/designs')
const { loadSuite } = require('../judge2/lld/runner/suite')
const { buildDesign } = require('../judge2/lld/build/build')
const { measure } = require('../judge2/lld/meter/meter')
const { consumerCalls } = require('../judge2/lld/meter/costs')
const { goalsOf } = require('../judge2/lld/engine/goals')
const { spread } = require('../judge2/lld/engine/demand')
const { MODELS } = require('../judge2/lld/engine/models')

const ROOT = path.join(__dirname, '../../content/problems2')
const LATENCY = loadLatencyTable()
before(async () => { await getPythonRuntime() })

// One design of a problem, built and measured as L-G14 does it
async function measured(slug, name) {
  const runtime = await getPythonRuntime()
  const suite = loadSuite(slug)
  const { canvas, files } = loadDesigns(slug, { root: ROOT }).design(name)
  const built = await buildDesign({ canvas, files, problem: suite.problem, runtime, latency: LATENCY, seed: suite.seed })
  assert.deepStrictEqual(built.errors, [])
  const sources = Object.fromEntries(Object.entries(built.workspace.python).map(([p, m]) => [p, m.source]))
  const setup = { seed: suite.seed, files: sources, parts: built.parts, latency: LATENCY, frontdoor: built.frontdoor, limits: suite.limits }
  const [{ workload }] = suite.tests.find((t) => t.id === 'L-G14').runs
  const out = measure({ runtime, setup, workload })
  assert.strictEqual(out.ok, true, out.reason)
  return out.costs
}
const count = (rows, part, operation) => (rows.find((r) => r.part === part && r.operation === operation) || { count: 0 }).count

// Why: the warm-up's queued writes were once counted on the opens measured after it, so a design that queues on a
// create failed for load that no open makes
test('queued work is billed to the request that queued it, and the warm-up to nobody', async () => {
  const costs = await measured('paste-bin', 'correct/sql-draft-queue-worker')
  const [open, create] = costs.endpoints
  assert.deepStrictEqual(open.after, [])
  assert.strictEqual(count(create.after, 'pastes_db', 'UPDATE'), 1)
  assert.strictEqual(count(create.after, 'paste_jobs', 'DeleteMessage'), 1)
})

// Why: a stream, a topic, a delayed message and a schedule each deliver later; each must still know whose work it is
test('every later delivery knows the request that caused it, and a schedule has none', async () => {
  const runtime = await getPythonRuntime()
  const app = `from katta import APIRouter, queue, topic, stream
router = APIRouter()

@router.post("/orders")
def order():
    queue("later").send_message(MessageBody="x", DelaySeconds=60)
    topic("events").publish(Message="x")
    stream("log").send(value="x")
    return {}
`
  const write = (key) => `from katta import kv\n\ndef on_message(msg):\n    kv("seen").put_item(Item={"id": "${key}"})\n`
  const handler = (key) => `from katta import kv\n\ndef handler(event, context):\n    kv("seen").put_item(Item={"id": "${key}"})\n`
  const worker = (name, source) => ({ name, kind: 'worker', file: `${name}.py`, source, copies: 2, arrows: ['seen'] })
  const yamlOf = (kind, name, text) => {
    const { data, lines } = require('../judge2/lld/load/workspace').yamlConfig(`${name}.yaml`, text)
    return { name, kind, file: `${name}.yaml`, config: data, lines }
  }
  const out = runtime.runTest({
    seed: 1, latency: LATENCY, meter: true,
    files: { 'app.py': app, 'from_queue.py': write('q'), 'from_stream.py': write('s'), 'from_topic.py': handler('t'), 'from_clock.py': handler('c') },
    parts: [
      { name: 'app', kind: 'server', file: 'app.py', copies: 1, arrows: ['later', 'events', 'log'] },
      queuePart('later', 'queues:\n  later: {}\n'), topicPart('events', 'topics:\n  events:\n    subscriptions:\n      - to: from_topic\n'),
      streamPart('log', 'topics:\n  log: {}\n'), kvPart('seen', 'tables:\n  seen:\n    partition_key: {name: id, type: S}\n'),
      worker('from_queue', 'later'), worker('from_stream', 'log'),
      { name: 'from_topic', kind: 'function', file: 'from_topic.py', trigger: 'pubsub', arrows: ['seen'] },
      { name: 'from_clock', kind: 'function', file: 'from_clock.py', arrows: ['seen'] },
      yamlOf('scheduler', 'cron', 'schedules:\n  tick:\n    every: 1 minute\n    target: from_clock\n    payload: {}\n'),
    ],
    frontdoor: { endpoints: [{ title: 'Order', method: 'POST', path: '/orders', called_by: ['shop'], response: { status: 200 } }], callers: { shop: { enter: 'app' } }, caller_names: {} },
    steps: [{ send: { method: 'POST', path: '/orders' } }, { send: { method: 'POST', path: '/orders' } }, { drain_ms: 900000 }],
  })
  assert.strictEqual(out.ok, true, JSON.stringify(out.violations))
  const [first, second, later] = out.steps
  const [r1, r2] = [first.trace.request_id, second.trace.request_id]
  const causes = (part) => later.deliveries.flatMap((d) => d.hops).filter((h) => h.part === 'seen' && h.detail.meter)
    .filter((h) => later.deliveries.some((d) => d.hops.includes(h) && d.hops.some((x) => x.part === part)))
    .map((h) => h.detail.meter.causes).sort()
  for (const part of ['from_queue', 'from_stream', 'from_topic']) assert.deepStrictEqual(causes(part), [[r1], [r2]], part)
  assert.ok(causes('from_clock').length && causes('from_clock').every((c) => c.length === 0 || c[0] === null), JSON.stringify(causes('from_clock')))
})

// Why: only the first cache was priced, so a design with a CDN and a cache behind it was charged for misses it has not
test('each cache is priced by its own hits: the CDN in front, the cache behind it', async () => {
  const costs = await measured('paste-bin', 'correct/object-storage')
  const [open] = costs.endpoints
  assert.deepStrictEqual(costs.caches.map((c) => [c.part, c.hitRatio > 0]), [['cdn', true], ['paste_cache', true]])
  assert.strictEqual(open.cache.part, 'cdn')
  assert.strictEqual(open.cache.miss.cache.part, 'paste_cache')
  // Why: the bucket is reached only by a miss of both
  assert.ok(count(open.calls, 'paste_files', 'get_object') < 1 - open.cache.hitRatio, JSON.stringify(open.calls))
})

// Why: AWS's first-byte figure (150 ms) put every miss over the paste bin's 80 ms, which the HLD judge accepts
test('object storage answers as fast as the HLD judge says it does', () => {
  assert.deepStrictEqual([MODELS['object-storage'].p99.read, MODELS['object-storage'].p99.write], [30, 50])
})

// Why: a sample request meets one server group or shard by chance; the load must not follow that chance
test('server groups behind one balancer, and two stores with one file, share the load', () => {
  const rows = [{ part: 'a', operation: 'GET', kind: 'server', count: 1, bytes: 10 }, { part: 'db1', operation: 'SELECT', kind: 'sql-database', count: 0.8, bytes: 10 },
    { part: 'db2', operation: 'SELECT', kind: 'sql-database', count: 0.2, bytes: 10 }, { part: 'db1', operation: 'UPDATE', kind: 'sql-database', count: 1, bytes: 10 }]
  const endpoint = { calls: rows, after: [], path: [], hitCalls: [] }
  const design = { spreads: [['a', 'b']], twins: [['db1', 'db2']] }
  const state = (dead) => ({ parts: new Map(['a', 'b'].map((n) => [n, { groups: [{ units: n === dead ? 0 : 1, dead: 0 }] }])) })
  const shares = (dead) => Object.fromEntries(spread(design, state(dead), [endpoint])[0].calls.map((r) => [`${r.part} ${r.operation}`, r.count]))
  assert.deepStrictEqual(shares(null), { 'db1 UPDATE': 1, 'a GET': 0.5, 'b GET': 0.5, 'db1 SELECT': 0.5, 'db2 SELECT': 0.5 })
  // Why: a group with no copy left takes nothing once the health check has seen it
  assert.strictEqual(shares('b')['a GET'], 1)
})

// Why: a stream reader's Poll and Commit were charged on top of the reader's fixed source calls
test('a reader\'s own calls to its stream are its fixed cost, not work per message', () => {
  const hop = (part, operation) => ({ part, operation })
  const [reader] = consumerCalls([{ hops: [hop('log', 'Poll'), hop('w', 'on_message'), hop('db', 'SELECT'), hop('log', 'Commit')] }], { log: 'event-stream', w: 'worker', db: 'sql-database' })
  assert.deepStrictEqual(reader.calls.map((r) => r.operation), ['SELECT'])
})

// Why: an idle stream reader made every test step each 100 ms, so "days later" took most of a minute
test('an idle stream reader is stepped at its keep-alive, not every 100 ms', async () => {
  const runtime = await getPythonRuntime()
  const out = runtime.runInWorld({
    seed: 1, latency: LATENCY,
    files: { 'app.py': 'from katta import stream\ndef put():\n    stream("log").send(value="x")\n    return 1\n', 'w.py': 'def on_message(msg):\n    print("got")\n' },
    parts: [streamPart('log', 'topics:\n  log: {}\n'), { name: 'w', kind: 'worker', file: 'w.py', source: 'log', copies: 2 }],
    calls: [{ module: 'app', function: 'put' }, { advance_ms: 86400000 }],
  })
  assert.strictEqual(out.ok, true, JSON.stringify(out.violations))
  assert.strictEqual(out.deliveries.filter((d) => d.logs.includes('got')).length, 1)
  assert.ok(out.timeline.steps < 2000, String(out.timeline.steps))
})

// Why: 64 copies imported in every world took most of a race test; a copy may only wait when nothing could tell
test('a later copy imports on its first request, as if it had started with the first', async () => {
  const runtime = await getPythonRuntime()
  const source = (line) => `import json, random, time\nfrom katta import APIRouter\nrouter = APIRouter()\n${line}\n\n@router.get('/x')\ndef x():\n    return {"v": V}\n`
  const out = runtime.evalTrusted(`
from katta.world import World
import json
latency = json.loads(${JSON.stringify(JSON.stringify(LATENCY))})
result = []
for text in json.loads(${JSON.stringify(JSON.stringify([source('V = time.time()'), source('V = random.random()')]))}):
    w = World(1, {"srv.py": text, "app.py": "from katta import http\\ndef hit():\\n    return http('srv').get('/x').json()['v']\\n"},
              parts=[{"name": "srv", "kind": "server", "file": "srv.py", "copies": 3}], latency=latency)
    started = len(w.reader_table_modules())
    w.clock.advance(60000)
    values = [w.request("app", "hit").response for _ in range(3)]
    result.append([started, len(set(values))])
result
`)
  // Why: with a clock read, every copy reads the start; with a random draw, all import at once and each its own
  assert.deepStrictEqual(out, [[1, 1], [3, 3]])
})

// Why: a design whose every request runs to the statement limit made the meter send hundreds of them
test('the meter stops sending an endpoint that keeps running into a limit', async () => {
  const runtime = await getPythonRuntime()
  const app = 'from katta import APIRouter\nrouter = APIRouter()\n\n@router.get("/x")\ndef x():\n    for i in range(10**9):\n        pass\n'
  const send = { send: { method: 'GET', path: '/x' }, mark: { endpoint: 'GET /x' } }
  const out = runtime.runTest({
    seed: 1, latency: LATENCY, meter: true, files: { 'app.py': app }, parts: [{ name: 'app', kind: 'server', file: 'app.py', copies: 1 }],
    frontdoor: { endpoints: [{ title: 'X', method: 'GET', path: '/x', called_by: ['c'], response: { status: 200 } }], callers: { c: { enter: 'app' } }, caller_names: {} },
    steps: [send, send, send, send, send],
  })
  assert.deepStrictEqual(out.steps.map((s) => !!s.skipped), [false, false, false, true, true])
})

// Why: asking a partition for its length raised inside the simulator and ended the whole judging as a Judge Error
test('a key-value table with a sort key reports its size', async () => {
  const runtime = await getPythonRuntime()
  const out = runtime.runTest({
    seed: 1, latency: LATENCY, meter: true,
    files: { 'app.py': 'from katta import APIRouter, kv\nrouter = APIRouter()\n\n@router.post("/x")\ndef x():\n    for s in ("a", "b"):\n        kv("seats").put_item(Item={"id": "1", "s": s})\n    return {}\n' },
    parts: [{ name: 'app', kind: 'server', file: 'app.py', copies: 1, arrows: ['seats'] }, kvPart('seats', 'tables:\n  seats:\n    partition_key: {name: id, type: S}\n    sort_key: {name: s, type: S}\n')],
    frontdoor: { endpoints: [{ title: 'X', method: 'POST', path: '/x', called_by: ['c'], response: { status: 200 } }], callers: { c: { enter: 'app' } }, caller_names: {} },
    steps: [{ send: { method: 'POST', path: '/x' } }, { actions: [{ part: 'seats', action: 'sizes' }] }],
  })
  assert.deepStrictEqual(out.steps[1].results, [{ seats: 2 }])
})

// Why: ticket booking's create sits under a show (POST /shows/{show_id}/bookings), so its id had no producer and the
// lookup's example was judged against a booking that was never made
test('an id made by a create under another path is made before it is opened', () => {
  const [open] = loadSuite('ticket-booking').tests.filter((t) => t.id === 'L-G01' && t.title.startsWith('GET /bookings/'))
  assert.deepStrictEqual(open.steps.map((step) => `${step.method} ${step.path}`), ['POST /shows/ipl-final/bookings', 'GET /bookings/$p_booking_id'])
})

// Why: safe_to_retry was read as "is a read", so a booking counted as one and the growth of data was never checked
test('reads are the GETs; a create that may be sent again still writes', () => {
  const { problem, tests } = loadSuite('ticket-booking')
  const goals = goalsOf(problem, tests.find((t) => t.id === 'L-G14').runs[0].workload)
  assert.deepStrictEqual([...goals.reads].sort(), ['GET /bookings/{booking_id}', 'GET /shows/{show_id}/seats'])
  assert.ok(goals.peakToAverage > 1, String(goals.peakToAverage))
})

// Why: every sample request went to one show, so a design split by show had all its load on one shard
test('a path value that no request makes is spread over the sample', () => {
  const { tests } = loadSuite('ticket-booking')
  const [{ workload }] = tests.find((t) => t.id === 'L-G14').runs
  const shows = new Set(workload.steps.filter((s) => s.mark && s.send.path.startsWith('/shows/')).map((s) => s.send.path.split('/')[2]))
  assert.strictEqual(shows.size, 10, [...shows].join(' '))
})

// Why: a reader's one drawing is judged by both judges; the pilot's url-shortener drawings had too few copies for the HLD
test('every correct LLD drawing passes the HLD judge', async () => {
  const { prepareProblem, judgeDesign } = require('../judge2/hld')
  const { createNodeStore } = require('../judge2/hld/load/nodeStore')
  for (const slug of fs.readdirSync(ROOT).filter((s) => fs.existsSync(path.join(ROOT, s, 'lld/designs/correct')))) {
    const prepared = await prepareProblem({ problem: slug, store: createNodeStore(), mode: 'submit' })
    const { problem } = loadSuite(slug)
    const serves = problem.endpoints.map((e) => `${e.method} ${e.path}`)
    const designs = loadDesigns(slug, { root: ROOT })
    for (const name of designs.listed('correct')) {
      const { canvas } = designs.design(`correct/${name}`)
      // Why the component as the kind: that is what the reader's drawing holds ("azure.table-storage"), and the HLD judge
      // resolves it to its block itself
      const parts = canvas.parts.map(({ settings, component, ...p }) => ({ name: p.id, zone: null, ...p, kind: component || p.kind, ...(p.kind === 'server' || p.kind === 'function' ? { serves } : {}) }))
      assert.strictEqual(judgeDesign(prepared, { parts, arrows: canvas.arrows }).verdict, 'design_accepted', `${slug} ${name}`)
    }
  }
})
