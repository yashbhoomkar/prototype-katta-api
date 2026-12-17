'use strict'
// Why this file exists: one entry point that does what a judge job needs (compile the files, run the scenarios, hand
// back structured results), shared by the server's runner and the browser. The verdict itself is built from these
// results by judge.js.
const { Engine } = require('./engine')
const { ScenarioRunner } = require('./scenario')

// the scenario statuses after which nothing more can be learned: memory (WebAssembly memory never shrinks, JUDGE.md
// 5.3), a broken protocol, a worker that is gone; later scenarios are reported as skipped
const STOPS = new Set(['mle', 'protocol', 'timeout', 'aborted', 'crash'])

// what a worker that ended means: the 30 s backstop is "timeout"; running out of JavaScript heap is memory (JUDGE.md 6.1)
const statusForGone = (reason) => (reason === 'timeout' ? 'timeout' : reason === 'js_memory' ? 'mle' : reason === 'aborted' ? 'aborted' : 'crash')

// a scenario that did not pass: anything but completed, or one that broke the wiring (skipped ones never ran)
const failed = (r) => r.status !== 'completed' && r.status !== 'skipped' ? true : !!(r.violations && r.violations.length)

// job: { files, parts, scenarios, contract?, options?, afterCompile?, skipHiddenAfterFailure? }; host: the Python side (in-process or a worker)
// afterCompile(compile): called once the files are compiled (whether they compiled or not) and may return a result to end the job
//   there. Why a hook: the checks that need the compile's facts (the shape of each file, the contract, the static wiring,
//   JUDGE.md 5.1 and 5.2) belong to the stage before any test runs, and this is where those facts first exist.
// skipHiddenAfterFailure: a hidden test is not run once a test before it has failed. Why: the verdict is already the earlier
//   failure (JUDGE.md 7.2 shows hidden tests only when every visible one passed), so running them would only spend the
//   reader's 30 seconds.
const judgeSubmission = async (host, job) => {
  const engine = new Engine({ host, parts: job.parts, options: job.options })
  let compile
  try {
    compile = await engine.begin(job.files, job.contract)
  } catch (e) {
    if (!e.hostGone) throw e
    return { stage: 'cut_off', reason: e.reason, status: statusForGone(e.reason), scenarios: [], lines: 0 }
  }
  if (job.afterCompile) {
    const stop = job.afterCompile(compile)
    if (stop) return { scenarios: [], lines: 0, ...stop }
  }
  if (!compile.ok) return { stage: 'compile', errors: compile.errors, scenarios: [], lines: 0 }
  const runner = new ScenarioRunner(engine, { types: job.contract && job.contract.types })
  const results = []
  let stopped = null
  for (const scenario of job.scenarios) {
    if (stopped || (job.skipHiddenAfterFailure && scenario.hidden && results.some(failed))) {
      results.push({ id: scenario.id, hidden: !!scenario.hidden, status: 'skipped', steps: [] })
      continue
    }
    let r
    try {
      r = await runner.run(scenario)
    } catch (e) {
      if (!e.hostGone) throw e
      // the worker ended in the middle of this scenario (the backstop, JavaScript heap, a crash): the scenario is the one that was running
      r = { id: scenario.id, hidden: !!scenario.hidden, status: statusForGone(e.reason), error: { kind: 'host', reason: e.reason }, steps: [] }
    }
    results.push(r)
    // the whole submission's line budget: Time Limit Exceeded for the submission, naming no test (JUDGE.md 5.3)
    if (r.status === 'tle' && r.error && r.error.limit === 'submission') stopped = 'submission_lines'
    else if (STOPS.has(r.status)) stopped = r.status
  }
  let lines = null
  try {
    lines = (await host.call('lines', {})).result.lines
  } catch (e) {
    if (!e.hostGone) throw e
  }
  return { stage: 'scenarios', scenarios: results, lines, stopped, internalError: engine.internalError }
}

module.exports = { judgeSubmission }
