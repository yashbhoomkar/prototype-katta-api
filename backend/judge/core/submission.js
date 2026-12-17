'use strict'
// Why this file exists: one entry point that does what a judge job needs in step 1 (compile the files, run the
// scenarios, hand back structured results), shared by the server's runner and the browser. The verdict itself is
// built from these results in step 2.
const { Engine } = require('./engine')
const { ScenarioRunner } = require('./scenario')

// the scenario statuses after which nothing more can be learned: memory (WebAssembly memory never shrinks, JUDGE.md
// 5.3), a broken protocol, a worker that is gone; later scenarios are reported as skipped
const STOPS = new Set(['mle', 'protocol', 'timeout', 'aborted', 'crash'])

// what a worker that ended means: the 30 s backstop is "timeout"; running out of JavaScript heap is memory (JUDGE.md 6.1)
const statusForGone = (reason) => (reason === 'timeout' ? 'timeout' : reason === 'js_memory' ? 'mle' : reason === 'aborted' ? 'aborted' : 'crash')

// job: { files, parts, scenarios, contract?, options? }; host: the Python side (in-process or a worker)
const judgeSubmission = async (host, job) => {
  const engine = new Engine({ host, parts: job.parts, options: job.options })
  let compile
  try {
    compile = await engine.begin(job.files, job.contract)
  } catch (e) {
    if (!e.hostGone) throw e
    return { stage: 'cut_off', reason: e.reason, status: statusForGone(e.reason), scenarios: [], lines: 0 }
  }
  if (!compile.ok) return { stage: 'compile', errors: compile.errors, scenarios: [], lines: 0 }
  const runner = new ScenarioRunner(engine)
  const results = []
  let stopped = null
  for (const scenario of job.scenarios) {
    if (stopped) {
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
