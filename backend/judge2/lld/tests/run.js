// Running one normalized test through the executor and finding its first failure (23 section 9, "A test run", steps
// 3 to 6). Shared by every test kind: a kind adds rules about its rows, never another way to run them.
const { firstFailure, checkInput, toleratedAnswer, eventOf } = require('./steps')
const { getCheck } = require('../checks')
const { resolveFaults } = require('../faults')
const { LIMIT_VERDICTS } = require('../verdict/verdict')
const { mayBeOld } = require('../transformers/old_reads')

// The check of a test over one run, as a failure or null. Why the check after the steps: an invariant over responses
// that already broke their own expectations would only repeat that failure in vaguer words.
function checkFailure(ctx, test, results, bindings, schedule) {
  if (!test.check) return null
  // Why after the test's own steps: the one more step runOnce added for a check that reads the parts
  const outside = (results[test.steps.length]?.results || []).flatMap((snapshot) => snapshot.calls)
  const verdict = getCheck(test.check.name).check(checkInput(test, results, bindings, schedule, outside), test.check.params, ctx)
  if (verdict.pass) return null
  // Why the first reader error of the run: a crash behind a broken invariant is a Runtime Error (verdict/verdict.js)
  const traces = [...results.map((r) => r && r.trace), ...(schedule ? schedule.traces : [])]
  const crashed = traces.find((t) => t && t.error)
  return { check: test.check.name, reason: verdict.reason, ...(crashed ? { error: crashed.error } : {}) }
}

// L-G13 on every test: a request that passed a limit fails, even if its test would accept the answer.
function limitFailure(traces) {
  const over = traces.find((t) => t && t.error && LIMIT_VERDICTS[t.error.kind])
  return over ? { step: null, reason: over.error.message, error: over.error, trace: over } : null
}

// The first failure of one run: its steps, then its check, then the limits.
function judgeRun(ctx, test, results, bindings, stopped, schedule) {
  const failed = firstFailure(test, results, bindings, stopped, schedule)
  if (failed) return failed
  const limit = limitFailure([...results.map((r) => r && r.trace), ...(schedule ? schedule.traces : [])])
  // Why the limit before the check: the requests after it were not sent (testrun.py), so the check would judge half a
  // run. Why no check after a tolerated fault answer: the check would judge an error response as if it were the real
  // one, and after a write or a capture answered that way the values it needs may never have been made
  return limit || (toleratedAnswer(test, results) ? null : checkFailure(ctx, test, results, bindings, schedule))
}

// Why added to the reason and not to `error`: the verdict stays what the test found; the reader still learns that
// their code raised, which is often why (a worker that crashed leaves a count at 0 and nothing else says so).
function withCrash(failure, crash) {
  if (!failure || failure.error || failure.trace?.error || !crash) return failure
  const at = crash.file ? ` (${crash.file} line ${crash.line})` : ''
  return { ...failure, reason: `${failure.reason}. Your code raised first: ${crash.kind}: ${crash.message}${at}`, crash }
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

// Whether some read of a run was old: in its world, or in the world of any schedule of its race (katta/testrun.py)
function readOld(out) {
  return Boolean(out.old_read || out.steps.some((s) => s && s.at_once && (s.at_once.schedules || []).some((x) => x.old_read)))
}

// One concrete test, one world. Why a fresh world each: what one run stored must not be seen by the next.
function runOnce(ctx, test) {
  let old = false
  const result = judgeOnce(ctx, test, (out) => { old = readOld(out) })
  return { ...result, old }
}

function judgeOnce(ctx, test, ran) {
  // Why `?.`: a row made by hand may name no registered check, and a tolerated answer means it is never asked
  const asks = test.check && getCheck(test.check.name)?.actions
  // Why `keep`: the executor returns what an action answered only when asked (katta/testrun.py)
  const last = asks ? [{ actions: asks(ctx.setup.parts), keep: true }] : []
  const out = ctx.runtime.runTest({ ...ctx.setup, ...(test.race || {}), steps: [...resolveFaults(test.python, ctx.setup.parts), ...last] })
  if (out.ok) ran(out)
  if (!out.ok) {
    // Why possible at all: build and wiring passed for the same files, so this is a world that cannot be built for a
    // reason only the run sees; it is reported, never thrown, so the other tests still run.
    const v = out.violations[0] || {}
    // Why its own kind kept: an answer too large to read is a limit of the reader's design, not a world that would not build
    const kind = v.kind === 'OutputTooLarge' ? v.kind : 'BuildFailed'
    return { failure: { step: null, reason: `the design could not run: ${v.message || out.error}`, error: { kind, message: v.message || out.error } }, traces: [] }
  }
  if (test.atOnceIndex === null) {
    const failure = withCrash(judgeRun(ctx, test, out.steps, out.bindings, out.stopped, null), out.crash)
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
  const resultsOf = (schedule) => [...pre, { at_once: true }, ...(schedule.after || [])]
  // Why a diverged schedule is judged by the behaviour model alone: its answer is made up by the replay (race.py), so
  // the test's own expectations do not hold for it (23 section 5, "For L9"). Without the model (Run in the browser) it
  // is not judged. Decided by Claude, owner to confirm.
  const judged = race.schedules.filter((s) => !s.diverged)
  for (const schedule of judged) {
    const results = resultsOf(schedule)
    // Why L-G10's model check is not repeated here: all its schedules go to the model in one call below
    const own = test.check && test.check.name === 'matches_model' ? { ...test, check: null } : test
    const failure = judgeRun(ctx, own, results, schedule.after_bindings || out.bindings, schedule.after_stopped, schedule)
    // Why `told` and not the label: the reader reads this
    if (failure) return { failure: { ...failure, schedule: schedule.told }, traces: tracesOf(results, schedule) }
  }
  const byModel = getCheck('matches_model').judgeSchedules(ctx, test, pre.filter((r) => r.trace).map((r) => eventOf(r.request, r.trace)), race.schedules)
  if (byModel) return { failure: { ...byModel.failure, schedule: byModel.schedule.told }, traces: tracesOf(resultsOf(byModel.schedule), byModel.schedule) }
  const first = judged[0]
  return { failure: null, traces: first ? tracesOf(resultsOf(first), first) : tracesOf(pre, null) }
}

// ctx: { runtime, model (model.py's text, server only), setup: run_world's setup ({ seed, files, parts, ... }) }.
// Returns { failure, traces } or { skip } (tests/result.js turns it into a TestResult). A row with `runs` (a generic
// test, tests/generic.js) runs them in order and stops at the first failure.
function runTest(ctx, test) {
  // Why a skip and not a pass: a design without the part was not tried against this test
  // Why mayBeOld for every need: only L-G17 needs a SQL database, and it can use only one whose standby is read
  const parts = ctx.setup.parts.filter((p) => mayBeOld(p, ctx.setup.files))
  if (test.needs && !parts.some((p) => test.needs.kinds.includes(p.kind))) return { skip: `your design has no ${test.needs.what}` }
  if (!test.runs) return runOnce(ctx, test)
  let shown = []
  for (const run of test.runs) {
    const out = runOnce(ctx, run)
    // Why a row that only notes passes over a failure without an old read: it is a plain bug of the design, which the
    // row's note would blame on old data; other tests judge it
    if (out.failure && (!test.noteOnly || out.old)) {
      const failure = { ...out.failure, ...(run.source ? { source: run.source } : {}) }
      // Why here: the one place that sees every kind of failure of a run (answer, reader error, limit, build). The
      // row passes and says what was seen (tests/generic.js sets noteOnly)
      return test.noteOnly ? { failure: null, note: failure, parts, traces: out.traces } : { failure, traces: out.traces }
    }
    if (!shown.length) shown = out.traces
  }
  return { failure: null, traces: shown }
}

module.exports = { runTest }
