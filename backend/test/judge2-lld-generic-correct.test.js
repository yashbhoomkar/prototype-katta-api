// Every correct URL shortener design passes every test, the generic ones included (23-LLD-JUDGE-PLAN.md section 8).
// Why its own file: judging them all takes tens of seconds, so it runs beside the other test files.
const test = require('node:test')
const assert = require('node:assert')

const { getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')
const { design, listed } = require('./judge2LldDesignKit')
const { loadSuite } = require('../judge2/lld/runner/suite')
const { judgeDesign } = require('../judge2/lld/runner/runner')

const LATENCY = loadLatencyTable()
const SUITE = loadSuite('url-shortener')
// Why these: the only generic tests a correct design may skip, for want of the part
const PART_TESTS = { 'L-G05': 'cache', 'L-G07': 'queue', 'L-G09': 'cache', 'L-G15k': 'cache', 'L-G15l': 'queue',
  // Why a list: this one applies to a drawing with any of the three
  'L-G17': ['key-value-store', 'document-database', 'wide-column-database'] }

// Why one helper: judged once for the verdict and once more for determinism
const judge = async (name) => judgeDesign({ ...design(name), suite: SUITE, runtime: await getPythonRuntime(), latency: LATENCY, include: 'all' })
// Why without durations: they are the only wall-clock values
const stable = (r) => JSON.parse(JSON.stringify(r, (k, v) => (k === 'duration_ms' ? undefined : v)))

test('every correct design passes every test, with no false verdict', async () => {
  // Why: each part test must be tried by at least one correct design, or "no false verdict" proves nothing about it
  const tried = new Set()
  for (const name of listed('correct')) {
    const r = await judge(`correct/${name}`)
    assert.deepStrictEqual(r.errors, [], name)
    assert.deepStrictEqual(r.results.filter((x) => x.status === 'fail'), [], name)
    assert.strictEqual(r.verdict, 'Accepted', name)
    assert.strictEqual(r.results.length, SUITE.tests.length, name)
    for (const x of r.results) {
      // Why checked against the drawing: a hidden skip shows its title only, so the reason is not read from it
      if (x.status === 'skip') assert.ok(PART_TESTS[x.id] && !design(`correct/${name}`).canvas.parts.some((p) => [].concat(PART_TESTS[x.id]).includes(p.kind)), `${name} skipped ${x.id}: ${x.summary}`)
      else tried.add(x.id)
    }
  }
  assert.deepStrictEqual(Object.keys(PART_TESTS).filter((id) => !tried.has(id)), [])
})

// Why: same seed, same result (21 section 13)
test('the same design judged twice gives the same results', async () => {
  assert.deepStrictEqual(stable(await judge('correct/sql-queue-expiry')), stable(await judge('correct/sql-queue-expiry')))
  assert.deepStrictEqual(stable(await judge('wrong/check-then-insert')), stable(await judge('wrong/check-then-insert')))
})
