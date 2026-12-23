// tests: the URL shortener's two Azure calibration designs do their work as Azure parts. The judges accept them (lld
// calibrate), but no test of theirs looks at what the parts hold, such as the click log.
const { test, before } = require('node:test')
const assert = require('node:assert')
const path = require('node:path')
const YAML = require('yaml')
const fs = require('node:fs')
const K = require('./judge2LldKit')
const { buildDesign } = require('../judge2/lld/build/build')
const { loadDesigns } = require('../judge2/lld/calibrate/designs')

const root = path.join(__dirname, '../../content/problems2')
const problem = YAML.parse(fs.readFileSync(path.join(root, 'url-shortener/problem.yaml'), 'utf8'))
const designs = loadDesigns('url-shortener', { root })
let runtime
before(async () => { runtime = await K.getPythonRuntime() })

const send = (method, p, caller, body) => ({ send: { method, path: p, caller, ...(body && { body }) } })

// One create and two opens of it on a design, then what the named parts hold
async function run(name, parts) {
  const { canvas, files } = designs.design(name)
  const built = await buildDesign({ canvas, files, problem, runtime, latency: K.loadLatencyTable() })
  assert.deepStrictEqual([built.ok, built.errors, built.wiringFound], [true, [], []])
  const open = send('GET', '/links/diwali', 'customer')
  const out = runtime.runInWorld({
    seed: 1, files, parts: built.parts, latency: K.loadLatencyTable(), frontdoor: built.frontdoor,
    calls: [send('POST', '/links', 'marketing', { url: 'https://ubereats.example/a', alias: 'diwali' }), open, open,
      { advance_ms: 2000 }, { actions: parts.map((part) => ({ part, action: 'snapshot' })) }],
  })
  assert.ok(out.ok, JSON.stringify(out.violations))
  assert.deepStrictEqual(out.traces.map((t) => t.response.status_code), [201, 200, 200])
  return { canvas, traces: out.traces, held: out.action_results.map((a) => a.result), errors: out.deliveries.map((d) => d.response && d.response.error).filter(Boolean) }
}

// Why `component`: without it the calibration would not check that the code and the drawing name the same service
test('the Table Storage design names its Azure services and keeps each link as one entity', async () => {
  const { canvas, held } = await run('correct/azure-table-storage', ['links_table'])
  assert.strictEqual(canvas.parts.find((p) => p.id === 'links_table').component, 'azure.table-storage')
  assert.deepStrictEqual(held[0].tables.links.map((e) => [e.PartitionKey, e.RowKey, e.url]), [['diwali', 'link', 'https://ubereats.example/a']])
})

// Why: a lost or failing click would not change any response, so the judges would never see it
test('the Cosmos DB design logs one entity per open through the queue and its worker', async () => {
  const { held, errors, traces } = await run('correct/azure-cosmos-service-bus', ['clicks_table', 'link_clicks'])
  assert.deepStrictEqual(errors, [])
  assert.deepStrictEqual(traces.map((t) => t.logs || []), [[], [], []])
  assert.deepStrictEqual(held[0].tables.clicks.map((e) => e.PartitionKey), ['diwali', 'diwali'])
  assert.deepStrictEqual(held[1].queues.clicks, [])
})
