// Verdicts of stages 3 and 4 (21-JUDGE-REWRITE.md section 7.1, 23-LLD-JUDGE-PLAN.md section 4, step 4), and the
// result's verdict: the first failing stage.
//
// Stage 3, response shapes (L-G01, L-G02): Wrong Response. Stage 4, behaviour (the problem's tests): Wrong Answer.
// Stage 5, the design re-test (L-G14, L-G15): Doesn't Scale under load, Not Fault Tolerant under a failure.
// In both, a failure whose response came from an error that escaped the reader's handler (a 500, 21 section 13 row 61)
// is Runtime Error, and one from a limit is Time or Memory Limit Exceeded (L-G13's verdicts, 23 section 7.1).
// Why an exception wins over the stage: "An error that escapes a handler becomes a 500, which gives Runtime Error,
// with the traceback" (23 section 4); calling a crash a wrong shape would send the reader to the wrong place.
// Decided by Claude, owner to confirm.

// Why by kind name: the sandbox's own error kinds (katta/sandbox/errors.py), read from the trace's error record.
const LIMIT_VERDICTS = Object.freeze({
  TimeLimitExceeded: 'Time Limit Exceeded',
  MemoryLimitExceeded: 'Memory Limit Exceeded',
  // Why memory: a response too large is the same budget, the bytes one request may hold (L-G13, "response size")
  ResponseTooLarge: 'Memory Limit Exceeded',
  // Why memory again: the run made more records of itself than can be read back (env/pyodideNode.js)
  OutputTooLarge: 'Memory Limit Exceeded',
})

// Why these names: the stages of 21 section 7.1 that L8 judges; build and wiring keep their own (Compile Error,
// Wiring Error) from build/ and wiring/.
const STAGE_VERDICTS = Object.freeze({ response: 'Wrong Response', behaviour: 'Wrong Answer', design: "Doesn't Scale", fault: 'Not Fault Tolerant' })

// The verdict of one failing test. `error` is the failing response's trace error record, or null.
function failureVerdict(stage, error) {
  if (error && LIMIT_VERDICTS[error.kind]) return LIMIT_VERDICTS[error.kind]
  if (error) return 'Runtime Error'
  return STAGE_VERDICTS[stage]
}

// Why 'Accepted' when nothing failed: every stage passed.
const PASSED = 'Accepted'

// The result's verdict and stage: the first failing test's, in run order (stage 3, then visible, then hidden tests).
function resultVerdict(results) {
  const first = results.find((r) => r.status === 'fail')
  return first ? { verdict: first.verdict, stage: first.stage } : { verdict: PASSED, stage: null }
}

module.exports = { failureVerdict, resultVerdict, PASSED, LIMIT_VERDICTS }
