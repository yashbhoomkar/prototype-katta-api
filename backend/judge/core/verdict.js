'use strict'
// Turns the stage results into one verdict: the stage order of JUDGE.md 7.1, and 7.2's rule that a hidden test shows only its title as one combined outcome.
// Used by judge.js; pure functions, shared by the browser and the server.
const C = require('./constants')
const { firstOf, fileOf, folderOf } = require('./parts')

// the verdict a scenario's status means when the test is visible (JUDGE.md 5.3 "Verdict")
const VERDICT_OF_STATUS = {
  wrong_answer: 'Wrong Answer',
  runtime_error: 'Runtime Error',
  setup_error: 'Runtime Error',
  protocol: 'Runtime Error',
  crash: 'Runtime Error',
  tle: 'Time Limit Exceeded',
  mle: 'Memory Limit Exceeded',
  timeout: 'Judge Timeout',
  harness: 'Judge Error',
  aborted: 'Judge Error'
}

// the one wording of a cut-off by the time limit, shared by Time Limit Exceeded and Judge Timeout so the reader gets the same advice
const TIMEOUT_MESSAGE = 'cut off by the time limit; long built-in work on big data is the usual cause'

// the last frame of a traceback ("order_service.py:14"), which is where the reader's code stopped
const lastFrame = (traceback) => (traceback && traceback.length ? traceback[traceback.length - 1] : null)
// the place a failure is shown at, or nothing when the traceback has no frame
const where = (frame) => (frame ? ` (${frame.file} line ${frame.line})` : '')

// Did this scenario fail? Anything but completed, or a completed one that broke the wiring (JUDGE.md 5.2). Skipped ones never ran.
const didFail = (res) => !!res && res.status !== 'skipped' && (res.status !== 'completed' || (res.violations && res.violations.length > 0))

// A step as a reader would write it, for "the input" of a failure that is not a call
const plainStep = (step) => (step === undefined ? null : step)

// What a visible test shows when it failed (JUDGE.md 7.2: the step, the input, what was expected and what came back, and the
// traceback of the reader's own frames). Only ever called for visible tests.
const visibleFailure = (res, test, limits, layout) => {
  const stepIndex = res.failedStep === null || res.failedStep === undefined ? null : res.failedStep
  const e = res.error || {}
  const rec = stepIndex === null ? null : res.steps[stepIndex]
  // the failure record: each case below adds the fields of its own status
  const out = { step: stepIndex === null ? null : stepIndex + 1 }
  switch (res.status) {
    case 'wrong_answer':
      Object.assign(out, { input: e.input || null, expected: e.expected, got: e.got, at: e.at || null }, rec && rec.fault && { fault: rec.fault })
      return { failure: out, message: e.message }
    case 'runtime_error':
      Object.assign(out, { input: (rec && rec.input) || plainStep(test.steps[stepIndex]), error: { type: e.type, message: e.message, traceback: e.traceback || [] } })
      if (rec && rec.fault) {
        // Why its own wording: the code did not answer the request at all, which a client sees as a 500; saying which part failed shows the failure it did not handle
        const f = rec.fault
        const when = `${f.part} ${f.with === 'timeout' ? 'timed out' : 'was unavailable'} on ${f.call}`
        const asked = rec.request ? `${rec.request.label} answered 500 (expected ${rec.request.status})` : `${rec.input ? rec.input.call : 'the call'} stopped with an error`
        Object.assign(out, { fault: f })
        return { failure: out, message: `while ${when}, ${asked}: ${e.type}: ${e.message}${where(lastFrame(e.traceback))}` }
      }
      return { failure: out, message: `${e.type}: ${e.message}${where(lastFrame(e.traceback))}` }
    case 'setup_error':
      // a file failed while it loaded: no step ran, so the failure is the file's own
      Object.assign(out, { file: e.part ? fileOf(layout, e.part) : null, error: { type: e.type, message: e.message, traceback: e.traceback || [] } })
      return { failure: out, message: `${e.part ? fileOf(layout, e.part) : 'a file'} failed while loading: ${e.type}: ${e.message}${where(lastFrame(e.traceback))}` }
    case 'tle':
      Object.assign(out, { input: (rec && rec.input) || plainStep(test.steps[stepIndex]), limit: e.limit })
      return { failure: out, message: e.limit === 'sdk_calls' ? `made more than ${limits.maxSdkCalls} SDK calls in this test` : `ran more than ${limits.linesPerScenario} lines of your code in this test` }
    case 'mle':
      return { failure: out, message: 'used more memory than the judge allows' }
    case 'timeout':
      return { failure: out, message: TIMEOUT_MESSAGE }
    case 'protocol':
      return { failure: out, message: 'the harness protocol was broken' }
    case 'crash':
      return { failure: out, message: 'the judge worker ended while running your code' }
    default:
      return { failure: out, message: e.message || 'the judge could not run this test' }
  }
}

// The Wiring Error of a call that broke the rules while a visible test ran (JUDGE.md 5.2: "naming the file, line, the call and
// the missing arrow, and highlighting the two parts"). The line comes from the reader's traceback when the error was not caught.
const runtimeWiringError = (layout, v, res) => {
  // a handler or a schedule is declared in a file: the service for @on, the scheduler's file for a schedule; a call is made by the file that makes it
  const part = v.op === 'on' ? v.to : v.from
  const entry = fileOf(layout, part)
  // the traceback frames of the failing call, to find where in the part's own files the call was made
  const frames = (res.error && res.error.traceback) || []
  // Why any file of the part's folder: a helper runs as the part that imported it (JUDGE.md 3.4), so the call may stand in one, and the line shown is the helper's
  const folder = folderOf(entry)
  const inPart = (f) => f.file === entry || (folder !== null && f.file.startsWith(`${folder}/`))
  let frame = null
  for (const f of frames) if (inPart(f)) frame = f
  const file = frame ? frame.file : entry
  const call = v.op === 'on' ? `@on("${v.from}")` : v.op === 'schedule' ? `Every(call=("${v.to}", ...))` : `${v.op}("${v.to}")`
  const a = firstOf(layout.byStem.get(v.from))
  const b = firstOf(layout.byStem.get(v.to) || layout.sinks)
  return {
    code: 'wiring_runtime',
    file,
    line: frame ? frame.line : null,
    col: null,
    call,
    arrow: `${fileOf(layout, v.from)} -> ${fileOf(layout, v.to)}`,
    parts: [a ? a.id : null, b ? b.id : null],
    message: `${call}: ${v.reason === 'no arrow' ? `there is no arrow from the part running ${fileOf(layout, v.from)} to the part running ${fileOf(layout, v.to)} (directly or through load balancers and gateways only; a queue does not count)` : v.reason}`
  }
}

// The result of a judge run, in the order of JUDGE.md 7.1. Returns { verdict, stage, message, passed, total, hiddenPassed, results, hints, errors? }.
//   r: what judgeSubmission returned; visible/hidden: the tests in the order they ran; mode: 'run' | 'submit'
//   scaleStage: () => { failure, scale, hints } (scaleStage.js), called only when every test passed; left out, a design that passes them is Accepted
//   incomplete: a text when some endpoints are not written yet (a partial Run, core/partial.js): what ran and did not fail is then Incomplete, and the scale stage is skipped
const buildResult = ({ r, mode, visible, hidden, layout, hints, options = {}, scaleStage = null, incomplete = null }) => {
  const limits = { linesPerScenario: options.linesPerScenario || C.LINES_PER_SCENARIO, maxSdkCalls: options.maxSdkCalls || C.MAX_SDK_CALLS }
  const total = visible.length
  // everything a result that stopped before any test ran has in common
  const early = (verdict, stage, message, errors) => ({ verdict, stage, message, passed: 0, total, hiddenPassed: false, results: [], hints, ...(errors && { errors }) })

  // 1. Compile Error, then Wiring Error: both were found before any test ran (compile.js)
  if (r.stage === 'static') return early(r.verdict, r.verdict === 'Compile Error' ? 'compile' : 'wiring', r.errors[0].message, r.errors)
  if (r.stage === 'compile') return early('Compile Error', 'compile', r.errors[0].message, r.errors)
  if (r.stage === 'cut_off') {
    // the worker ended while the files compiled: no test is involved, so nothing here can name one
    const verdict = VERDICT_OF_STATUS[r.status] || 'Judge Error'
    return early(verdict, 'compile', verdict === 'Judge Timeout' ? TIMEOUT_MESSAGE : 'the judge worker ended before your code could run')
  }
  // a bug in the judge is ours, whatever the code did (it is logged by the caller)
  if (r.internalError) return early('Judge Error', 'run', 'the judge failed; please submit again')

  const byId = new Map(r.scenarios.map((s) => [s.id, s]))
  const vis = visible.map((test) => ({ test, res: byId.get(test.id) }))
  const hid = hidden.map((test) => ({ test, res: byId.get(test.id) }))
  // a visible test passes when it completed and broke no wiring rule
  const passedVisible = (x) => x.res && x.res.status === 'completed' && !(x.res.violations && x.res.violations.length)
  const passed = vis.filter(passedVisible).length

  // The compact result of each visible test. A test that broke the whole-submission budget names no verdict of its own
  // (JUDGE.md 5.3), so it is shown as cut off.
  const submissionStop = r.stopped === 'submission_lines'
  const results = vis.map(({ test, res }) => {
    // Why `group` on every test: the page shows the generic tests apart from the problem's own (JUDGE.md 8.9)
    const base = { id: test.id, title: test.title, group: test.group || 'problem' }
    if (!res || res.status === 'skipped') return { ...base, status: 'skipped' }
    const log = res.log && res.log.length ? res.log.join('') : undefined
    if (res.violations && res.violations.length) {
      return { ...base, status: 'failed', verdict: 'Wiring Error', message: runtimeWiringError(layout, res.violations[0], res).message, lines: res.lines, ...(log && { log }) }
    }
    if (res.status === 'completed') return { ...base, status: 'passed', lines: res.lines, ...(log && { log }) }
    if (submissionStop && res.status === 'tle' && res.error && res.error.limit === 'submission') return { ...base, status: 'cut_off' }
    const { failure, message } = visibleFailure(res, test, limits, layout)
    return { ...base, status: 'failed', verdict: VERDICT_OF_STATUS[res.status] || 'Runtime Error', message, failure, lines: res.lines, ...(log && { log }) }
  })

  // the shape every verdict of the run stage shares, so each branch below only says what differs
  const out = (verdict, extra = {}) => ({ verdict, stage: 'run', message: null, passed, total, hiddenPassed: false, results, hints, ...extra })

  // 2. a call that broke the wiring in any visible test: Wiring Error outranks the other test failures (JUDGE.md 7.1)
  const wired = vis.find((x) => x.res && x.res.violations && x.res.violations.length)
  if (wired) {
    const errors = wired.res.violations.map((v) => runtimeWiringError(layout, v, wired.res))
    return out('Wiring Error', { stage: 'wiring', message: errors[0].message, errors })
  }

  // 3. the first test that did not pass, visible ones first (the order they ran in)
  const first = [...vis, ...hid].find((x) => didFail(x.res))
  if (first) {
    const { test, res } = first
    // the whole submission ran over its line budget: Time Limit Exceeded naming no test, whichever scenario was running, so a
    // correct but heavy design is never told that a hidden test is wrong (JUDGE.md 5.3)
    if (submissionStop && res.status === 'tle' && res.error && res.error.limit === 'submission') {
      return out('Time Limit Exceeded', { message: `the tests together used more than the budget for a whole submission (${C.LINES_PER_SUBMISSION} lines of your code or ${C.MAX_SDK_CALLS_PER_SUBMISSION} SDK calls)` })
    }
    if (hid.includes(first)) {
      // JUDGE.md 7.2: one combined outcome, with the title and nothing else (no message, type, line, value or count)
      return out('Wrong Answer', { message: null, failed: { id: test.id, title: test.title, hidden: true, group: test.group || 'problem' }, results: [...results, { id: test.id, title: test.title, group: test.group || 'problem', hidden: true, status: 'failed', verdict: 'Wrong Answer' }] })
    }
    const entry = results.find((x) => x.id === test.id)
    return out(entry.verdict, { message: entry.message, failed: { id: test.id, title: test.title, hidden: false, group: test.group || 'problem' } })
  }

  // 4. every test passed: the scale stages (JUDGE.md 7.1). Doesn't Scale (load and stress) comes before Not Fault Tolerant (failure), and
  // the scale stage orders its own tests that way, so its first failure is the verdict; Accepted when none failed.
  // Why before the scale stage: with endpoints missing there is no whole design to measure, and the answer is "keep writing", not a pass
  if (incomplete) return out('Incomplete', { message: incomplete })
  const hiddenPassed = mode === 'submit' && hid.every((x) => x.res && x.res.status === 'completed')
  if (!scaleStage) return out('Accepted', { hiddenPassed })
  const s = scaleStage()
  // the review hints come after the ones found before any test ran, and never change the verdict (JUDGE.md 5.6)
  const shown = { hiddenPassed, hints: [...hints, ...s.hints], scale: s.scale }
  if (s.failure) return out(s.failure.verdict, { ...shown, stage: 'scale', message: s.failure.message, failed: s.failure.failed, parts: s.failure.parts })
  return out('Accepted', shown)
}

module.exports = { buildResult }
