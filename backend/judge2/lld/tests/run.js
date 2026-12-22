// Running one normalized test through the executor and finding its first failure (23 section 9, "A test run", steps
// 3 to 6). Shared by every test kind: a kind adds rules about its rows, never another way to run them.
const { firstFailure, checkInput } = require('./steps')
const { getCheck } = require('../checks')

// The check of a test over one run, as a failure or null. Why the check after the steps: an invariant over responses
// that already broke their own expectations would only repeat that failure in vaguer words.
function checkFailure(test, results, bindings, schedule) {
  if (!test.check) return null
  const verdict = getCheck(test.check.name).check(checkInput(test, results, bindings, schedule), test.check.params)
  if (verdict.pass) return null
  // Why the first reader error of the run: a crash behind a broken invariant is a Runtime Error (verdict/verdict.js)
  const traces = [...results.map((r) => r && r.trace), ...(schedule ? schedule.traces : [])]
  const crashed = traces.find((t) => t && t.error)
  return { check: test.check.name, reason: verdict.reason, ...(crashed ? { error: crashed.error } : {}) }
}

// The traces one run shows (visible tests, 21 section 7.4). Why per step in order: the screen lists the requests of the
// test as the reader would read them.
function tracesOf(results, schedule) {
  const out = []
  for (const r of results) {
    if (r && r.trace) out.push(r.trace)
    if (r && r.at_once && schedule) out.push(...schedule.traces.filter(Boolean))
  }
  return out
}

// ctx: { runtime, setup: run_world's setup ({ seed, files, parts, latency, frontdoor }) }.
// Returns { failure, traces } (tests/result.js turns it into a TestResult).
function runTest(ctx, test) {
  const out = ctx.runtime.runTest({ ...ctx.setup, steps: test.python })
  if (!out.ok) {
    // Why possible at all: build and wiring passed for the same files, so this is a world that cannot be built for a
    // reason only the run sees; it is reported, never thrown, so the other tests still run.
    const v = out.violations[0] || {}
    return { failure: { step: null, reason: `the design could not run: ${v.message || out.error}`, error: { kind: 'BuildFailed', message: v.message || out.error } }, traces: [] }
  }
  if (test.atOnceIndex === null) {
    const failure = firstFailure(test, out.steps, out.bindings, out.stopped, null) || checkFailure(test, out.steps, out.bindings, null)
    return { failure, traces: tracesOf(out.steps, null) }
  }
  const pre = out.steps.slice(0, test.atOnceIndex)
  const race = out.steps[test.atOnceIndex] && out.steps[test.atOnceIndex].at_once
  if (!race) return { failure: firstFailure(test, out.steps, out.bindings, out.stopped, null) || { step: test.atOnceIndex, reason: 'was not run' }, traces: tracesOf(out.steps, null) }
  if (!race.ok) {
    // Why Runtime Error: the race runner refuses only when the reader's own code broke while its memory was saved
    // (race_memory.py) or the input was wrong, which the loader already refuses
    return { failure: { step: test.atOnceIndex, reason: race.error || 'the race could not run', error: { kind: 'RaceRefused', message: race.error } }, traces: tracesOf(pre, null) }
  }
  // Why a diverged schedule is not judged: its answer is made up by the replay (race.py); the behaviour model decides
  // it in L9 (23 section 5, "For L9"). Decided by Claude, owner to confirm.
  const judged = race.schedules.filter((s) => !s.diverged)
  for (const schedule of judged) {
    const results = [...pre, { at_once: true }, ...(schedule.after || [])]
    const bindings = schedule.after_bindings || out.bindings
    const failure = firstFailure(test, results, bindings, schedule.after_stopped, schedule) || checkFailure(test, results, bindings, schedule)
    if (failure) return { failure: { ...failure, schedule: schedule.label }, traces: tracesOf(results, schedule) }
  }
  const first = judged[0]
  return { failure: null, traces: first ? tracesOf([...pre, { at_once: true }, ...(first.after || [])], first) : tracesOf(pre, null) }
}

module.exports = { runTest }
