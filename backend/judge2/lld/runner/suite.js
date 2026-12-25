// A problem's LLD tests made ready to run, once per problem (23-LLD-JUDGE-PLAN.md section 9, steps 1 and 2): the
// generated stage-3 rows (contract/shapes.js), the visible and hidden rows, each found in the kind registry and its
// check's parameters checked when the problem loads.
// Why once: a suite is judged for every design and every Run, so parsing and checking it again per run would repeat the
// same work (CLAUDE.md: optimal code). Why every row is checked before any runs: a row the judge cannot run is the
// problem author's mistake and must fail CI, never a reader's result.
const fs = require('fs')
const path = require('path')
const { checkProblemFiles } = require('../load/problemFiles')
const { skipFor, settingsFor, genericProblems } = require('../load/genericTests')
const { genericTests } = require('../tests/generic')
const { shapeRows, endpointIndex } = require('../contract/shapes')
const { normalizeRow } = require('../tests/steps')
const { kindProblems } = require('../tests')
const { checkProblems } = require('../checks')

// Data in, suite out: { problem (problem.yaml's data), lld (lld.yaml's), visible, hidden (raw rows), model (model.py's
// text, server only) }.
// Why data and not files (23 section 10, D): the browser passes the public files it has (no hidden rows), the server
// and the tests pass everything; nothing here reads a disk.
// Returns { testsVersion, problemVersion, seed, model, limits, endpoints, tests, errors }; `tests` in run order: the
// generated L-G01/L-G02 rows, the problem's tests (tests/steps.js), then the other generic rows (tests/generic.js). A
// case that cannot be made carries `skip`.
function prepareSuite({ problem, lld, visible = [], hidden = [], model = null }) {
  const errors = genericProblems((lld && lld.generic) || {}).map((p) => `lld.yaml generic.${p.keys.join('.')}: ${p.message}`)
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
  // Why generated rows read only the visible tests: they are shown, so a hidden test's inputs must never reach them
  for (const { row, skip } of shapeRows(problem, visible, index)) {
    add(row, { visibility: 'visible', layer: 'L-G', generic: row.id, case: row.case, source: row.from, stage: 'response', endpoints: index, endpointsUnderTest: [row.endpoint] }, skipFor(lld, row.id) || skip)
  }
  for (const [rows, visibility] of [[visible, 'visible'], [hidden, 'hidden']]) {
    // Why retired rows are dropped: a retired id is a tombstone that never runs (23 section 7)
    for (const row of rows) if (!row.retired) add(row, { visibility, layer: 'L-S', stage: 'behaviour', endpoints: index })
  }
  // Why lld.yaml's seed: the same seed gives the same codes and race switches everywhere (lld.yaml says so)
  const seed = lld && lld.seed !== undefined ? lld.seed : 0
  // Why after the written rows: generic tests are made from the visible ones, and the cheaper tests fail first
  tests.push(...genericTests({ problem, lld, endpoints: index, seed, errors, hasModel: model !== null, written: tests.filter((t) => t.layer === 'L-S' && !t.skip && !t.fromDescription), visible: tests.filter((t) => t.layer === 'L-S' && t.visibility === 'visible' && !t.skip && !t.fromDescription) }))
  return {
    testsVersion: lld ? lld.tests_version : null,
    // Why on the suite: the build writes it on every outside-service part (build/build.js setOutsideRates)
    outsideRate: lld?.outside_service?.requests_per_second ?? null,
    // Why from lld.yaml: the one copy that Run, Submit, the calibration and the reader's page all read
    outsideFile: lld?.outside_service?.file ?? null,
    problemVersion: lld ? lld.problem_version : null,
    seed,
    model,
    // Why in the suite: L-G13's numbers apply to every test's world
    limits: settingsFor(lld, 'L-G13'),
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
  const broken = (problems) => new Error(`the LLD files of ${slug} cannot be judged with:\n${problems.join('\n')}`)
  // Why before preparing: the suite is built from these files, and a broken one would fail there with a TypeError
  // instead of the message that names the file and line
  if (files.errors.length) throw broken(files.errors.map((e) => `${e.file}${e.line ? `:${e.line}` : ''}: ${e.message}`))
  // Why read only here: the model never leaves the server; a missing one is already a checker error
  const modelFile = path.join(at, 'lld', 'model.py')
  const suite = prepareSuite({ ...files, model: fs.existsSync(modelFile) ? fs.readFileSync(modelFile, 'utf8') : null })
  if (suite.errors.length) throw broken(suite.errors)
  const ready = Object.freeze({ ...suite, problem: files.problem })
  cache.set(at, ready)
  return ready
}

module.exports = { prepareSuite, loadSuite }
