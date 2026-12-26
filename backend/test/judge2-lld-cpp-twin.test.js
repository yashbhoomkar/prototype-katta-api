// C++ against Python, field by field: the shown solution of a real problem in both languages, with and without its row
// lock, through the whole judge. Everything a test records must be equal: each answer, each call and its time, and each
// schedule of each race. This is the proof that a race pauses a compiled program exactly where it pauses Python.
const { test } = require('node:test')
const assert = require('node:assert')
const { skip, cppRuntime } = require('./judge2LldCppKit')
const { loadLatencyTable } = require('./judge2LldKit')
const { loadDesigns } = require('../judge2/lld/calibrate/designs')
const { createLldProblems, DEFAULT_ROOT } = require('../judge2/lld/submit/problems')
const { prepareSuite } = require('../judge2/lld/runner/suite')
const { judgeDesign } = require('../judge2/lld/runner/runner')
const { compileCanvas } = require('../judge2/lld/cpp/compile')
const { runLldJob } = require('../judge2/lld/submit/runner/job')

const SLUG = 'amazon-stock'
const DESIGN = 'correct/sql-stock-lock'
const designs = loadDesigns(SLUG, { root: DEFAULT_ROOT })
const { data } = createLldProblems().load(SLUG)

// Why the one change: leaving Python's `with db.transaction():` commits, whatever was found; leaving a C++ transaction
// rolls back. Both are right here, and only with the same ending do the two send the same calls.
const commitAlways = (text) => ['if (!row) fail(404', 'if (left < 0) fail(409', 'if (old) return'].reduce((t, line) => {
  assert.ok(t.includes(line))
  const [condition] = /^if \([^)]*\) /.exec(line)
  return t.replace(new RegExp(`${line.replace(/[()|]/g, '\\$&')}[^;]*;`), (all) => `${condition}{ tx.commit(); ${all.slice(condition.length)} }`)
}, text)

// Lines and files are the languages' own; everything else must be the same
const OWN = new Set(['lines', 'statements', 'file', 'line', 'at', 'lines_truncated'])
const shared = (value) => {
  if (Array.isArray(value)) return value.map(shared)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).filter(([k]) => !OWN.has(k)).map(([k, v]) => [k, shared(v)]))
}

// Every recorded run of the tests that race or that a reader sees, in order
async function recorded(design) {
  const runtime = await cppRuntime()
  const suite = { ...prepareSuite(data), problem: data.problem }
  suite.tests = suite.tests.filter((t) => t.visibility === 'visible' || JSON.stringify(t).includes('at_once'))
  const runs = []
  const real = runtime.runTest
  runtime.runTest = function (request) { const out = real.call(this, request); runs.push(shared(out)); return out }
  try {
    const compiled = design.language === 'cpp' ? await compileCanvas(design) : { ok: true }
    assert.ok(compiled.ok, JSON.stringify(compiled.errors))
    const result = await judgeDesign({ ...design, programs: compiled.programs, suite, runtime, latency: loadLatencyTable(), include: 'all' })
    return { runs, verdict: result.verdict, failed: result.results.filter((t) => t.status === 'fail').map((t) => t.id) }
  } finally {
    delete runtime.runTest
  }
}

for (const [title, unlock] of [['with its row lock', (t) => t], ['without its row lock', (t) => { assert.ok(t.includes(' FOR UPDATE')); return t.replace(' FOR UPDATE', '') }]]) {
  test(`${title}, C++ and Python record the same`, { skip }, async () => {
    const python = await recorded(designs.design(DESIGN, (f) => ({ ...f, 'stock_server.py': unlock(f['stock_server.py']) })))
    const cpp = await recorded(designs.design(`${DESIGN}@cpp`, (f) => ({ ...f, 'stock_server.cpp': commitAlways(unlock(f['stock_server.cpp'])) })))
    const schedules = python.runs.flatMap((r) => r.steps).flatMap((s) => (s.at_once ? s.at_once.schedules : []))
    // Why counted: a filter that lets no race through would compare nothing
    assert.ok(schedules.length > 50 && python.runs.length > 20, `${schedules.length} schedules in ${python.runs.length} runs`)
    assert.deepStrictEqual(cpp.failed, python.failed)
    assert.deepStrictEqual(cpp.runs, python.runs)
  })
}

const cppJob = async (edit = (f) => f, canvasEdit = (c) => c) => {
  const design = designs.design(`${DESIGN}@cpp`, edit)
  const compiled = await compileCanvas(design)
  assert.ok(compiled.ok, JSON.stringify(compiled.errors))
  return { kind: 'lld', data, language: 'cpp', canvas: canvasEdit(design.canvas), files: design.files, programs: compiled.programs }
}

test('a call to a part with no arrow to it is a Wiring Error at the client\'s line', { skip }, async () => {
  const out = await runLldJob(await cppJob(undefined, (c) => ({ ...c, arrows: c.arrows.filter((a) => a.to !== 'stock_db') })))
  assert.strictEqual(out.verdict, 'Wiring Error')
  assert.deepStrictEqual([out.errors[0].file, out.errors[0].line], ['stock_server.cpp', 6])
})

test('a part that was not compiled is told, and an unknown language is refused', { skip }, async () => {
  const job = await cppJob()
  const out = await runLldJob({ ...job, programs: {} })
  assert.deepStrictEqual([out.verdict, out.errors[0].message], ['Compile Error', 'stock_server.cpp has not been compiled'])
  assert.deepStrictEqual(await runLldJob({ ...job, language: 'rust' }), { stage: 'bad_job' })
  assert.deepStrictEqual(await runLldJob({ ...job, programs: undefined }), { stage: 'bad_job' })
})

// Why this case: the counter sits in the reader's code only. This search runs for minutes inside the library, compiled
// long before, so only the clock around the whole run can end it.
test('work inside the library that no counter sees is ended by the clock', { skip }, async () => {
  const slow = `static const std::string hay(24 << 20, 'a'); static const std::string needle = std::string(12 << 20, 'a') + "b";
  if (std::strstr(hay.c_str(), needle.c_str())) fail(500, "found");`
  const job = await cppJob((f) => ({ ...f, 'stock_server.cpp': f['stock_server.cpp'].replace('#include "katta.h"', '#include "katta.h"\n#include <cstring>').replace('int left = row', `for (int again = 0; again < 100000; ++again) { ${slow} }\n  int left = row`) }))
  const started = Date.now()
  const out = await runLldJob(job, { backstopMs: 4000 })
  assert.strictEqual(out.verdict, 'Time Limit Exceeded')
  assert.ok(Date.now() - started < 20000)
})
