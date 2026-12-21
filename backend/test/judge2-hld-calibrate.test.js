// tests: the calibrate command (backend/scripts/hld-calibrate.js) on the real URL shortener and on edited copies of it.
// Why: calibration is how the judge is checked against itself in CI; a calibrate that cannot fail would let a broken engine number or a
// lost witness through, so each way it must fail (a correct drawing refused, a wrong one accepted, a missing witness) is tried.
const { test } = require('node:test')
const assert = require('node:assert')
const { calibrate } = require('../scripts/hld-calibrate')
const { createNodeStore } = require('../judge2/hld/load/nodeStore')

const real = createNodeStore()
const DIR = 'url-shortener/hld'

// Why a wrapper store: the edits happen in memory, so the real content folder is never touched and each test starts from the real files
function edited(overrides, removed = []) {
  return {
    ...real,
    readText: async (p) => (Object.hasOwn(overrides, p) ? overrides[p] : removed.includes(p) ? null : real.readText(p)),
    listFiles: (dir) => real.listFiles(dir).filter((f) => !removed.includes(`${dir}/${f}`)),
  }
}

// Intent: the real problem passes calibration: 3 correct drawings accepted, every wrong one fails its must_fail, every H-S test has a witness
test('calibrate: the URL shortener is OK, with its three correct drawings and the witnesses', async () => {
  const r = await calibrate('url-shortener')
  assert.deepStrictEqual(r.errors, [])
  assert.strictEqual(r.rows.filter((x) => x.expect === 'correct' && x.result.verdict === 'design_accepted').length, 3)
  assert.ok(r.rows.filter((x) => x.expect === 'wrong').length >= 10)
  for (const id of ['H-S-us-01', 'H-S-us-02', 'H-S-us-03']) assert.ok(r.lines.some((l) => l.startsWith(`witness ${id}`) && l.endsWith('fails it')), id)
  assert.strictEqual(typeof r.testsVersion, 'number')
})

// Intent: "at least": a wrong drawing with extra failures is fine by default and an error with --exact
test('calibrate: extra failures are printed by default and an error with --exact', async () => {
  const loose = await calibrate('url-shortener')
  assert.ok(loose.lines.some((l) => l.includes('| extra ')))
  const strict = await calibrate('url-shortener', { exact: true })
  assert.ok(strict.errors.some((e) => /\(--exact\)/.test(e)))
})

// Intent: a correct drawing that is refused is an error: break the correct drawing by giving its servers one copy
test('calibrate: a correct drawing that does not get Design Accepted is an error', async () => {
  const f = `${DIR}/designs/correct/sql-replicas-two-zones.yaml`
  const text = (await real.readText(f)).replace(/copies:\s*\d+/g, 'copies: 1')
  assert.notStrictEqual(text, await real.readText(f))
  const r = await calibrate('url-shortener', { store: edited({ [f]: text }) })
  assert.ok(r.errors.some((e) => e.startsWith('correct/sql-replicas-two-zones: should be Design Accepted')), r.errors.join('\n'))
})

// Intent: a wrong drawing that the judge accepts is an error: make a wrong drawing into a copy of a correct one, still claiming its must_fail
test('calibrate: a wrong drawing that does not fail its must_fail test is an error', async () => {
  const good = await real.readText(`${DIR}/designs/correct/sql-replicas-two-zones.yaml`)
  const wrongFile = `${DIR}/designs/wrong/single-zone.yaml`
  const swapped = good.replace(/^expect: correct/m, 'expect: wrong\nmust_fail: [H-G13]')
  const r = await calibrate('url-shortener', { store: edited({ [wrongFile]: swapped }) })
  assert.ok(r.errors.some((e) => e.startsWith('wrong/single-zone: should fail H-G13 but did not')), r.errors.join('\n'))
})

// Intent: a problem-specific test whose witness is gone has no proof it works, which is an error
test('calibrate: a witness drawing that is missing, or that does not fail its test, is an error', async () => {
  const gone = `${DIR}/designs/wrong/no-cache-hot-partition.yaml`
  const r = await calibrate('url-shortener', { store: edited({}, [gone]) })
  assert.ok(r.errors.some((e) => /H-S-us-01: catches wrong\/no-cache-hot-partition, which is not a drawing/.test(e)), r.errors.join('\n'))
})

// Intent: fewer than three correct drawings is an error (22 section 7, rule 2)
test('calibrate: fewer than three correct drawings is an error', async () => {
  const r = await calibrate('url-shortener', { store: edited({}, [`${DIR}/designs/correct/cdn-sql-cache.yaml`]) })
  assert.ok(r.errors.some((e) => /at least 3 are needed/.test(e)), r.errors.join('\n'))
})

// Intent: a problem with no hld.yaml is reported as an error and not as a thrown exception
test('calibrate: a problem with no hld folder reports a missing file', async () => {
  const r = await calibrate('no-such-problem')
  assert.deepStrictEqual(r.errors, ['no-such-problem/hld/hld.yaml: missing'])
})
