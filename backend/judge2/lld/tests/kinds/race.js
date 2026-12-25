// TestKind `race` (23 section 7.2, the L5 replay of katta/race.py): requests sent at once, switched at every call to
// another part; every schedule must meet the expectations and the check.
// Why its own kind when invariants may race too: a race test exists to show the switching (it needs an at_once and a
// check), and the result screen tells the reader it ran under every schedule.
// It also makes L-G10 (23 section 7.1): pairs of the visible tests' writing requests, judged by the behaviour model.
const { AT_ONCE_LIMITS } = require('./common')
const { runTest } = require('../run')
const { pythonSteps } = require('../steps')
const { VAR_RE } = require('../../checks/values')
const { lagOf } = require('./probes')

// Why success and 409 only: a request refused for its own input (400, 404) writes nothing, so it cannot race
const writes = (step) => step.type === 'send' && step.method !== 'GET' && step.method !== 'HEAD' && !!step.expect && (step.expect.status < 400 || step.expect.status === 409)

// Every capture a value refers to. Why: a racing request may only use values its set-up captured
function refs(value, out = []) {
  if (typeof value === 'string') { const m = VAR_RE.exec(value); if (m) out.push(m[1]) } else if (value && typeof value === 'object') Object.values(value).forEach((v) => refs(v, out))
  return out
}

// One pair of writes as a test: the set-up, then both at once.
// Why no expectations on the racing requests: the behaviour model decides which answers are allowed together
function pairTest(test, setup, a, b, after) {
  const racing = [a, b].map((s) => ({ ...s, expect: null, expectAny: null, captures: [] }))
  // Why the reads afterwards: two writes may both answer right and still lose one of them (read, then write), which
  // only a later look shows
  const steps = [...setup, { type: 'at_once', sends: racing }, ...after]
  return { ...test, source: test.id, steps, atOnceIndex: setup.length, lastSendIndex: null, check: { name: 'matches_model', params: {} }, python: pythonSteps(steps), endpoints: [...new Set(racing.map((s) => s.endpoint))] }
}

// The pairs of a problem, the likeliest conflicts first: two different writes of one test, then each write with a
// second copy of itself (two callers asking for the same thing). `max` caps them.
function pairsOf(visible, max, wait) {
  const seen = new Set()
  const pairs = []
  const tests = visible.filter((t) => t.atOnceIndex === null)
  const add = (test, at, a, b) => {
    const setup = test.steps.slice(0, at)
    const bound = new Set(setup.flatMap((s) => (s.captures || []).map((c) => c.name)))
    if (pairs.length >= max || [a, b].some((s) => refs([s.body, s.path.split('/'), s.query]).some((name) => !bound.has(name)))) return
    // Why de-duplicated by what is run: several tests start with the same create
    const request = (s) => JSON.stringify([s.method, s.path, s.body ?? null, s.query ?? null])
    const key = JSON.stringify([pythonSteps(setup).map((p) => p.send || p), [request(a), request(b)].sort()])
    const reads = test.steps.filter((s) => s.type === 'send' && (s.method === 'GET' || s.method === 'HEAD') && refs([s.path.split('/'), s.query]).every((name) => bound.has(name)))
      .map((s) => ({ ...s, expect: null, expectAny: null, captures: [], skipUnbound: true }))
    const after = wait && reads.length ? [{ type: 'advance', ms: wait }, ...new Map(reads.map((s) => [JSON.stringify([s.path, s.query]), s])).values()] : []
    if (!seen.has(key)) { seen.add(key); pairs.push(pairTest(test, setup, a, b, after)) }
  }
  for (const test of tests) test.steps.forEach((a, i) => { if (writes(a)) test.steps.forEach((b, j) => { if (j > i && writes(b)) add(test, i, a, b) }) })
  for (const test of tests) test.steps.forEach((a, i) => { if (writes(a)) add(test, i, a, a) })
  return pairs
}

module.exports = {
  id: 'race',
  paramsSchema: {
    type: 'object',
    required: ['check'],
    allOf: [{ type: 'object', ...AT_ONCE_LIMITS }, { type: 'object', properties: { steps: { type: 'array', contains: { type: 'object', required: ['at_once'] } } } }],
  },
  // L-G10's rows: the first pair is visible (shown with its requests), the rest hidden.
  // Why the caps go on each run: the replay reads them per race (katta/race.py)
  generate({ problem, visible, settings }) {
    const pairs = pairsOf(visible, settings.max_pairs, settings.read_back && lagOf(problem)).map((t) => ({ ...t, race: { max_single: settings.max_single, max_double: settings.max_double } }))
    const none = 'the visible tests have no two writing requests'
    return [
      { visibility: 'visible', runs: pairs.slice(0, settings.visible_pairs), none },
      { visibility: 'hidden', runs: pairs.slice(settings.visible_pairs), none },
    ]
  },
  // Why the shared runner: every kind runs its steps the same way and returns the same outcome (23 section 10, L)
  run: runTest,
}
