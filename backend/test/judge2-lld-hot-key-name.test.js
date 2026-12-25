// Why: "One much-read key" did not say which item or which call it was (item O, instagram-likes).
const test = require('node:test')
const assert = require('node:assert')
const path = require('path')
const hotKey = require('../judge2/lld/tests/kinds/hot_key')
const { loadSuite } = require('../judge2/lld/runner/suite')
const { buildDesign } = require('../judge2/lld/build/build')
const { getPythonRuntime } = require('../judge2/lld/env/pyodideNode')
const { loadLatencyTable } = require('../judge2/lld/load/latencyTable')
const { design } = require('./judge2LldDesignKit')

test('the message of a hot key names the endpoint, the call, the part and the line', async () => {
  const suite = loadSuite('url-shortener', { root: path.join(__dirname, '../../content/problems2') })
  const runtime = await getPythonRuntime()
  const latency = loadLatencyTable()
  const d = design('correct/sql-unique-catch')
  const built = await buildDesign({ canvas: d.canvas, files: d.files, problem: suite.problem || require('yaml').parse(require('fs').readFileSync(path.join(__dirname, '../../content/problems2/url-shortener/problem.yaml'), 'utf8')), runtime, latency, seed: suite.seed })
  assert.ok(built.ok, JSON.stringify(built.errors))
  const files = Object.fromEntries(Object.entries(built.workspace.python).map(([p, m]) => [p, m.source]))
  const ctx = { runtime, setup: { seed: suite.seed, files, parts: built.parts, latency, frontdoor: built.frontdoor } }
  const row = suite.tests.find((t) => t.kind === 'hot_key')
  // Why a thousand times the peak with one key taking every read: whatever the design, one unit is then past its limit
  const hot = { ...row, runs: [{ ...row.runs[0], params: { share: 1, multiplier: 1000 } }] }
  const { failure } = hotKey.run(ctx, hot)
  assert.match(failure.reason, /The one key is read by GET \/links\/\{code\}: \S+.* on \w+ \(link_server\.py line \d+\)\./)
})
