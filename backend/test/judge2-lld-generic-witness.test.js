// Each generic test has a wrong design that fails it (23-LLD-JUDGE-PLAN.md section 8, rule 1; lld.yaml
// generic.catches).
// Why its own file: a world per run of every test, so it runs beside the other test files.
const test = require('node:test')
const assert = require('node:assert')

const { getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')
const { design } = require('./judge2LldDesignKit')
const { loadSuite } = require('../judge2/lld/runner/suite')
const { judgeDesign } = require('../judge2/lld/runner/runner')
const { checkProblemFiles } = require('../judge2/lld/load/problemFiles')

const LATENCY = loadLatencyTable()
const SUITE = loadSuite('url-shortener')
const CATCHES = checkProblemFiles('url-shortener').lld.generic.catches
// Why: L-G03 (two copies) has no result of its own, it shows in the other tests; L-G13 shows as a limit on them
const failedFor = {
  'L-G03': (failed) => failed.length > 0,
  'L-G13': (failed) => failed.some((x) => x.limit === 'L-G13'),
}

for (const [id, names] of Object.entries(CATCHES)) {
  test(`${id} fails its witness: ${names.join(', ')}`, async () => {
    for (const name of names) {
      // Why only the rows that can show it: judging every test for every witness repeats the calibration
      const tests = failedFor[id] ? SUITE.tests.filter((t) => !t.runs) : SUITE.tests.filter((t) => t.id === id)
      const r = await judgeDesign({ ...design(name), suite: { ...SUITE, tests }, runtime: await getPythonRuntime(), latency: LATENCY, include: 'all' })
      assert.deepStrictEqual(r.errors, [], name)
      const failed = r.results.filter((x) => x.status === 'fail')
      assert.ok(failedFor[id] ? failedFor[id](failed) : failed.some((x) => x.id === id), `${name} does not fail ${id}`)
    }
  })
}
