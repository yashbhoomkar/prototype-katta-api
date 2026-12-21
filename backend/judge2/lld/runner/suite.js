// A problem's LLD tests made ready to run, once per problem (23-LLD-JUDGE-PLAN.md section 9, steps 1 and 2): the
// generated stage-3 rows (contract/shapes.js), the visible and hidden rows, each found in the kind registry and its
// check's parameters checked when the problem loads.
// Why once: a suite is judged for every design and every Run, so parsing and checking it again per run would repeat the
// same work (CLAUDE.md: optimal code). Why every row is checked before any runs: a row the judge cannot run is the
// problem author's mistake and must fail CI, never a reader's result.
const path = require('path')
const { checkProblemFiles } = require('../load/problemFiles')
const { shapeRows, endpointIndex } = require('../contract/shapes')
const { normalizeRow } = require('../tests/steps')
const { kindProblems } = require('../tests')
const { checkProblems } = require('../checks')

// Data in, suite out: { problem (problem.yaml's data), lld (lld.yaml's), visible, hidden (raw rows) }.
// Why data and not files (23 section 10, D): the browser passes the public files it has (no hidden rows), the server
// and the tests pass everything; nothing here reads a disk.
// Returns { testsVersion, problemVersion, seed, endpoints, tests, errors }; `tests` in run order, each a normalized
// test (tests/steps.js), a generated case that cannot be made carrying `skip`.
function prepareSuite({ problem, lld, visible = [], hidden = [] }) {
  const errors = []
  const endpoints = Array.isArray(problem && problem.endpoints) ? problem.endpoints : []
  const index = endpointIndex(endpoints)
  const tests = []
  // Why one adder: a generated row and a written row are checked and normalized the same way, skip or not
  const add = (row, meta, skip) => {
    const label = `${row.id}${meta.case ? ` (${meta.case})` : ''}`
    if (skip) {
      tests.push({ ...normalizeRow({ ...row, steps: [] }, meta), skip })
      return
    }
    for (const m of kindProblems(row)) errors.push(`${label}: ${m}`)
    const test = normalizeRow(row, meta)
    if (test.check) for (const m of checkProblems(test.check, test)) errors.push(`${label}: ${m}`)
    tests.push(test)
  }
  // Why lld.yaml's skips apply here too: a generic test that wrongly fails a correct design of this problem gets a skip
  // there, with its reason (23 section 8, rule 2); the reason is what the result shows.
  const skips = new Map(((lld && lld.generic && lld.generic.skips) || []).map((s) => [s.test, `skipped for this problem: ${s.reason}`]))
  // Why generated rows read only the visible tests: they are shown, so a hidden test's inputs must never reach them
  for (const { row, skip } of shapeRows(problem, visible, index)) {
    add(row, { visibility: 'visible', layer: 'L-G', generic: row.id, case: row.case, source: row.from, stage: 'response', endpoints: index, endpointsUnderTest: [row.endpoint] }, skips.get(row.id) || skip)
  }
  for (const [rows, visibility] of [[visible, 'visible'], [hidden, 'hidden']]) {
    // Why retired rows are dropped: a retired id is a tombstone that never runs (23 section 7)
    for (const row of rows) if (!row.retired) add(row, { visibility, layer: 'L-S', stage: 'behaviour', endpoints: index })
  }
  return {
    testsVersion: lld ? lld.tests_version : null,
    problemVersion: lld ? lld.problem_version : null,
    // Why lld.yaml's seed: the same seed gives the same codes and race switches everywhere (lld.yaml says so)
    seed: lld && lld.seed !== undefined ? lld.seed : 0,
    endpoints: endpoints.map((e) => `${e.method} ${e.path}`),
    tests,
    errors,
  }
}

// Why cached per folder: the server and the calibration load a problem once and judge many designs with it.
const cache = new Map()

// The suite of one problem read from content/problems2/<slug>/ (the server's and CI's way; the browser calls
// prepareSuite with what it has). Throws when the files are broken, because no design can be judged fairly then.
function loadSuite(slug, { root } = {}) {
  const at = path.resolve(root || path.join(__dirname, '..', '..', '..', '..', 'content', 'problems2'), slug)
  if (cache.has(at)) return cache.get(at)
  const files = checkProblemFiles(slug, root ? { root } : {})
  const suite = prepareSuite(files)
  const problems = [...files.errors.map((e) => `${e.file}${e.line ? `:${e.line}` : ''}: ${e.message}`), ...suite.errors]
  if (problems.length) throw new Error(`the LLD files of ${slug} cannot be judged with:\n${problems.join('\n')}`)
  const ready = Object.freeze({ ...suite, problem: files.problem })
  cache.set(at, ready)
  return ready
}

module.exports = { prepareSuite, loadSuite }
