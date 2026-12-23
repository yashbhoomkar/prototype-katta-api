// What a queue or stream reader that takes several messages at once costs (meter/batches.js): measured by running the
// reader on the batch it would see at the problem's load, so writing once per batch is billed as that, and a reader that
// works message by message, or gets one message at a time, costs what it did.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const { getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')
const { design } = require('./judge2LldDesignKit')
const { loadSuite } = require('../judge2/lld/runner/suite')
const { buildDesign } = require('../judge2/lld/build/build')
const { measure } = require('../judge2/lld/meter/meter')
const { distinctKeys } = require('../judge2/lld/meter/workload')
const { shapeProblems } = require('../judge2/lld/meter/shape')

const LATENCY = loadLatencyTable()
const SUITE = loadSuite('url-shortener')
const [{ workload }] = SUITE.tests.find((t) => t.id === 'L-G14').runs

// Why the three readers: each does one of the things a batch can be used for, so their costs must differ
const HEAD = 'from katta import sql\n\ndb = sql("links_db")\n\n'
const WRITE = 'db.execute("INSERT INTO click_batches (batch, counts) VALUES (%s, %s) ON CONFLICT (batch) DO NOTHING", '
const ONE_WRITE = `${HEAD}def handler(event, context):\n    records = event["Records"]\n    ${WRITE}(records[0]["messageId"], str(len(records))))\n`
const WRITE_EACH = `${HEAD}def handler(event, context):\n    for r in event["Records"]:\n        ${WRITE}(r["messageId"], r["body"]))\n`
const WORKER = `${HEAD}def on_message(msg):\n    ${WRITE}(str(msg.offset), msg.value.decode()))\n`

// The calibration's batching design with another reader: a function on the queue, or a worker on a stream
function clicks(code, { stream = false } = {}) {
  const d = design('correct/sql-queue-click-batches')
  if (!stream) return { ...d, files: { ...d.files, 'click_recorder.py': code } }
  d.files['link_server.py'] = d.files['link_server.py']
    .replace('queue\n', 'queue, stream\n').replace('clicks = queue("link_clicks")', 'clicks = stream("link_clicks")')
    .replace('clicks.send_message(MessageBody=code)', 'clicks.send("link_clicks", code.encode())')
  delete d.files['click_recorder.py']
  d.files['link_clicks.yaml'] = 'topics:\n  link_clicks: {}\n'
  d.files['click_reader.py'] = code
  d.canvas.parts = d.canvas.parts.filter((p) => p.id !== 'click_recorder').map((p) => (p.id === 'link_clicks' ? { ...p, kind: 'event-stream', sizes: { shards: 8 } } : p))
  d.canvas.parts.push({ id: 'click_reader', kind: 'worker', sizes: { copies: 8 }, settings: { source: 'link_clicks' } })
  d.canvas.arrows = d.canvas.arrows.filter((a) => a.to !== 'click_recorder' && a.from !== 'click_recorder')
    .concat({ from: 'link_clicks', to: 'click_reader' }, { from: 'click_reader', to: 'links_db' })
  return d
}

// One design built and measured; `load` replaces the workload's peak and `parts` changes a built part's spec
async function measured({ canvas, files }, { peakRps = workload.peakRps, parts = (p) => p } = {}) {
  const runtime = await getPythonRuntime()
  const built = await buildDesign({ canvas, files, problem: SUITE.problem, runtime, latency: LATENCY, seed: SUITE.seed })
  assert.deepStrictEqual(built.errors, [])
  const sources = Object.fromEntries(Object.entries(built.workspace.python).map(([p, m]) => [p, m.source]))
  const setup = { seed: SUITE.seed, files: sources, parts: built.parts.map(parts), latency: LATENCY, frontdoor: built.frontdoor, limits: SUITE.limits }
  const out = measure({ runtime, setup, workload: { ...workload, peakRps } })
  assert.strictEqual(out.ok, true, out.reason)
  assert.strictEqual(out.failure, null)
  assert.deepStrictEqual(shapeProblems(out.costs), [])
  return out.costs
}

// Calls a click of one part's operation, after the answer
const perClick = (costs, part, operation) => costs.endpoints.find((e) => e.endpoint === 'GET /links/{code}').after
  .filter((r) => r.part === part && r.operation === operation).reduce((sum, r) => sum + r.count, 0)

test('a function that writes once per batch is billed a write per batch, at the batch its source allows', async () => {
  const costs = await measured(clicks(ONE_WRITE))
  // Why 10: the function's own batch size, never more however much waits
  assert.ok(Math.abs(perClick(costs, 'links_db', 'INSERT') - 0.1) < 1e-9)
  assert.ok(Math.abs(perClick(costs, 'link_clicks', 'ReceiveMessage') - 0.1) < 1e-9)
  const [reader] = costs.consumers
  assert.deepStrictEqual([reader.batch, reader.calls.map((r) => [r.operation, r.count])], [10, [['INSERT', 0.1]]])
})

test('a function that writes each message of its batch is billed a write per message', async () => {
  const costs = await measured(clicks(WRITE_EACH))
  assert.ok(Math.abs(perClick(costs, 'links_db', 'INSERT') - 1) < 1e-9)
  // Why still a tenth: one receive really does hand over ten
  assert.ok(Math.abs(perClick(costs, 'link_clicks', 'ReceiveMessage') - 0.1) < 1e-9)
  assert.strictEqual(costs.consumers[0].batch, undefined)
})

test('at low load a batch holds one message, and nothing is discounted', async () => {
  const costs = await measured(clicks(ONE_WRITE), { peakRps: 20 })
  assert.deepStrictEqual([perClick(costs, 'links_db', 'INSERT'), perClick(costs, 'link_clicks', 'ReceiveMessage'), costs.consumers[0].batch], [1, 1, undefined])
})

test('a batch size the settings forbid is never used', async () => {
  const costs = await measured(clicks(ONE_WRITE), { parts: (p) => (p.name === 'click_recorder' ? { ...p, batch_size: 1 } : p) })
  assert.deepStrictEqual([perClick(costs, 'links_db', 'INSERT'), costs.consumers[0].batch], [1, undefined])
})

test('a stream\'s worker polls and commits once for many records, and still works one at a time', async () => {
  const costs = await measured(clicks(WORKER, { stream: true }))
  assert.ok(Math.abs(perClick(costs, 'links_db', 'INSERT') - 1) < 1e-9)
  for (const operation of ['Poll', 'Commit']) assert.ok(perClick(costs, 'link_clicks', operation) <= 0.05, operation)
})

test('the batched costs are the same on every run', async () => {
  assert.deepStrictEqual(await measured(clicks(ONE_WRITE)), await measured(clicks(ONE_WRITE)))
})

test('the keys a batch touches follow the problem\'s skew over its real records', () => {
  const skew = { topFraction: 0.01, topShare: 0.9 }
  // Why: 100 opens of 100 million links, 1 million of them hot, are about 100 links
  assert.ok(distinctKeys(100, 100000000, skew) >= 99)
  assert.strictEqual(distinctKeys(100, 1, skew), 1)
  // Why about 10 hot and 10 cold: 90 draws over 10 hot keys meet them all, 10 over 990 others are all new
  assert.ok(Math.abs(distinctKeys(100, 1000, skew) - 20) <= 1)
})

test('the pollers counted for a queue\'s function are the timeline\'s', () => {
  const read = (file) => fs.readFileSync(path.join(__dirname, '..', 'judge2', 'lld', file), 'utf8')
  const of = (text) => /FUNCTION_POLLERS = (\d+)/.exec(text)[1]
  assert.strictEqual(of(read('meter/batches.js')), of(read('runtime/katta/timeline.py')))
})
