'use strict'
// Why this file exists: the rules of calibration (23 section 8), apart from running anything: what each design must get,
// whether it got that, whether the two ways of running it agree, and whether the expectations agree with the tests'
// own `catches`.

// Why L-G15 is left out for a wrong design with no drawing.yaml: it is drawn on the smallest drawing, so it fails the
// load and failure tests for its sizes, not for the mistake it is there to show; designs that bring sizes are exact
const RETEST = /^L-G15/
// Why these two have no row of their own: L-G03 (two copies) and L-G13 (limits) hold in every test
const NO_ROW = new Set(['L-G03', 'L-G13'])

// The tests a result fails, once each (a generic test has a result per endpoint). `sized`: whether the re-test counts
const failedIds = (result, sized) => [...new Set(result.results.filter((t) => t.status === 'fail' && (sized || !RETEST.test(t.id))).map((t) => t.id))]

// expected: a calibration.yaml entry, or undefined for a correct design (Accepted, nothing failed). -> [differences]
function compareDesign(name, expected, result, sized) {
  const correct = name.startsWith('correct/')
  if (!correct && !expected) return ['has no expected result in calibration.yaml']
  const want = correct ? { verdict: 'Accepted', fails: [] } : expected
  if (!result.results) return [`could not be judged (${result.stage || result.verdict})`]
  const got = failedIds(result, correct || sized)
  const out = []
  if (result.verdict !== want.verdict) out.push(`verdict is ${result.verdict}, expected ${want.verdict}`)
  const missing = want.fails.filter((id) => !got.includes(id))
  const extra = got.filter((id) => !want.fails.includes(id))
  if (missing.length) out.push(`did not fail ${missing.join(', ')}`)
  if (extra.length) out.push(`also failed ${extra.join(', ')}`)
  return out
}

// The first field where two results differ, as a path, or null. Why field by field: "not identical" alone helps nobody
function firstDifference(a, b, at = 'result') {
  if (Object.is(a, b)) return null
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return at
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const found = firstDifference(a[key], b[key], `${at}.${key}`)
    if (found) return found
  }
  return null
}

// Every test that names a wrong design as its witness is among that design's expected failures.
function witnessProblems(expected, tests, lld) {
  const pairs = [
    ...tests.filter((t) => !t.retired).flatMap((t) => (t.catches || []).map((w) => [t.id, w])),
    ...Object.entries((lld.generic && lld.generic.catches) || {}).flatMap(([id, names]) => names.map((w) => [id, w])),
  ]
  return pairs
    .filter(([id, name]) => !NO_ROW.has(id) && !(expected[name] && expected[name].fails.includes(id)))
    .map(([id, name]) => `${id} names ${name} in catches, but calibration.yaml does not expect that failure`)
}

module.exports = { compareDesign, firstDifference, failedIds, witnessProblems }
