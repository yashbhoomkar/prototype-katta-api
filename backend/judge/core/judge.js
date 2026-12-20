'use strict'
// judgeDesign: Run and Submit are the same code (JUDGE.md 5): it takes the judge file, the canvas, the files and a mode, runs compile, wiring, correctness and scale in order and returns the verdict.
// Used by judge/runner/job.js (Submit) and by the browser (Run); the Python host is passed in because it is the one thing that differs.
const { judgeSubmission } = require('./submission')
const { buildLayout, makeAllow, engineParts } = require('./parts')
const { classifyParts } = require('./compile')
const { isHttpProblem, checkCompiled, runnable, endpointStates, incompleteMessage } = require('./partial')
const { buildResult } = require('./verdict')
const { runScaleStage } = require('./scaleStage')
const { genericTests } = require('./generic')
const { judgeHld } = require('./hld')

// a part's name as the reader sees it (its label, else its id)
const nameOfPart = (layout, id) => {
  const n = layout.nodes.get(id)
  return n ? n.label || n.id : id
}

// "name: type" -> "type" (JUDGE.md 8.1)
const typeOfParam = (p) => p.slice(p.indexOf(':') + 1).trim()
// "name: type" -> "name": each call step carries its argument names, so an HTTP request can be built and a mismatch named
const nameOfParam = (p) => p.split(':')[0].trim()

// Where the correctness tests are. The full judge file (server) holds them as `correctness`, with a hidden flag; the public
// one (GET /problems/:slug/judge, JUDGE.md 10) holds the visible ones among `tests.visible`, told from the scale tests by
// having steps, and only the titles of the hidden ones. So Run works from either, and Submit needs the full file.
const correctnessOf = (judge) => judge.correctness || ((judge.tests && judge.tests.visible) || []).filter((t) => Array.isArray(t.steps))

// The steps of a test as the runner wants them: a call knows its parameter types (so each argument becomes the problem's
// record type, JUDGE.md 3.1) and the type it must return (JUDGE.md 5.3)
const prepareSteps = (steps, functions) =>
  steps.map((step) => {
    const name = step.call !== undefined ? step.call : step.expect_query
    const fn = name !== undefined ? functions.get(name) : null
    return fn ? { ...step, sig: fn.params.map(typeOfParam), names: fn.params.map(nameOfParam), returns: fn.returns, ...(fn.http && { http: fn.http }) } : step
  })

// Judges one design.
//   host:    the Python side (core/pyinit.js in the browser and the tests, the runner's worker on the server)
//   judge:   the problem's judge (JUDGE.md 8); mode 'submit' needs the full file with the hidden tests, 'run' works from the public one
//   canvas:  the canvas document, format 1 (API-DESIGN 3.3.1), already validated
//   files:   the files document { language, files: { path: text }, notes: { nodeId: text } } (JUDGE.md 9.1)
//   lookup:  Map component id -> the component (role, block, model, defaults, propsByKey), as services/componentStore.js builds it: the scale stage needs
//            the simulator's capacity model and defaults too (JUDGE.md 8.6)
//   phase:   'hld' judges the canvas alone (host may be null, files are ignored), 'lld' always judges the code, undefined keeps the old guess from the files (JUDGE.md 5.7)
//   options: engine limits, for tests
// Returns { phase, verdict, stage, message, passed, total, hiddenPassed, results, hints, errors?, failed?, described?, scale?, parts?, endpoints? }:
//   endpoints: for an lld judge of a problem whose functions all have `http` (JUDGE.md 5.8): [{ name, method, path, state, passed, total }], from the visible tests only
//   passed and total count the visible tests only, and hiddenPassed is whether every hidden test passed (false when they did not
//   run: in Run, or after a visible test failed), so nothing here depends on how many hidden tests there are (JUDGE.md 7.2).
const judgeDesign = async (host, { judge, canvas, files, mode, phase, lookup, options = {} }) => {
  if (mode !== 'run' && mode !== 'submit') throw new Error('mode must be "run" or "submit"')
  // Why a throw and not a fallback: a wrong word is a bug in the caller, and guessing would judge something the reader did not ask for (as `mode` does)
  if (phase !== undefined && phase !== 'hld' && phase !== 'lld') throw new Error('phase must be "hld" or "lld"')
  // Why every result says which phase was judged: a caller that sent no phase (an old client) still learns whether it got the design judge or the code judge
  const r = await judgeByPhase(host, { judge, canvas, files, mode, phase, lookup, options })
  return { ...r, phase: r.hld ? 'hld' : 'lld' }
}

// The judging itself, apart from judgeDesign's argument checks and the phase it writes on the result.
const judgeByPhase = async (host, { judge, canvas, files, mode, phase, lookup, options }) => {
  if (mode === 'submit' && !judge.correctness) throw new Error('Submit needs the full judge file (with its hidden tests), not the public one')
  const tests = correctnessOf(judge)
  const visible = tests.filter((t) => t.hidden !== true)
  // Why hidden tests come last: the memory mark never shrinks, so visible tests must run in the same order and from the same
  // state in Run and Submit; only hidden ones, which come after, can be pushed over by what earlier ones left (JUDGE.md 5.3)
  // Why the generic tests come after the problem's own hidden ones: the problem's tests name its own rules, so a design that breaks one of them hears about it first (JUDGE.md 8.9)
  const hidden = mode === 'submit' ? [...tests.filter((t) => t.hidden === true), ...genericTests(judge, visible)] : []
  // Why before anything reads the files: the HLD button judges the design whatever code exists, so the files, the hints about them and the host are never touched,
  // and no hint or message here asks the reader to write code (toCode stays empty)
  if (phase === 'hld') return judgeHld({ judge, canvas, lookup, mode, visible, toCode: [], plain: true, hints: [] })
  const doc = files || {}
  const sources = doc.files || {}
  const externals = new Set((judge.externals || []).map((e) => e.name))
  const layout = buildLayout(canvas, lookup)
  const cls = classifyParts(layout, doc, judge, externals)
  const extra = []
  if (doc.language !== 'python') extra.push({ code: 'language', message: 'the files must be Python (language "python")' })

  // JUDGE.md 5.7: a design whose parts are not coded yet is judged on its canvas alone (the HLD judge), in Run and in Submit. That is the case when some
  // part is described but not coded (5.1: coded parts are never judged on their own while others are missing), or when no part has code at all.
  // Why a half-coded design with no descriptions still gets the code judge's errors: the reader is writing code, and "x has no file yet" is the next step
  const fileParts = [...layout.nodes.values()].filter((n) => n.kind).length
  const notCoded = cls.errors.filter((e) => e.code === 'described_not_coded' || e.code === 'missing_file')
  // Why a canvas with no part that takes code counts too: a problem opens with its callers only, and "no server yet" is a mistake in the design, never a Compile Error
  // Why not in the LLD phase: the reader pressed the code button, so a part with no code is the Compile Error classifyParts already made, never a design verdict
  if (phase !== 'lld' && (cls.described.length || notCoded.length === fileParts)) {
    const toCode = notCoded.map((e) => ({ part: e.part, name: nameOfPart(layout, e.part) }))
    return judgeHld({ judge, canvas, lookup, mode, visible, toCode, hints: cls.hints })
  }

  const parts = engineParts(layout, sources, judge)

  // the same rule function for the static check and for every call at run time (JUDGE.md 5.2)
  const allow = makeAllow(layout, externals)
  const functions = new Map((judge.functions || []).map((f) => [f.name, f]))
  // Why the endpoint rules only for an lld judge of a problem with `http`: a problem without routes, or a judge that was not told the phase, behaves as it always did (JUDGE.md 5.8)
  const endpoints = phase === 'lld' && isHttpProblem(judge)
  // Why only Run is partial: Submit judges the whole design, so an endpoint not written is a Compile Error there (JUDGE.md 5.1)
  const partial = endpoints && mode === 'run'
  // Why the scenarios and the facts are read after the compile: which tests can run depends on which endpoints are written, and only the compiled files say
  let scenarios = [...visible, ...hidden].map((t) => ({ id: t.id, title: t.title, hidden: t.hidden === true, steps: prepareSteps(t.steps, functions) }))

  // Compile, then wiring: both need what Python read from the files, which first exists once they are compiled (each file is
  // parsed once, and the facts are shared by every check below). They end the job before any test runs.
  // Why a Map that afterCompile fills: the engine is built before the files are compiled, and only the compiled files say which function serves which
  // route (endpoints.js), so the engine is given the Map now and reads it when it runs. The same for `skip`, the parts a partial run does not load.
  const routes = new Map()
  const skip = new Set()
  let unwritten = null
  // runs once the compile stage has produced its facts: stops the run on an error that still counts, and records which endpoints and tests a partial run skips (JUDGE.md 5.8)
  const afterCompile = (compile) => {
    const c = checkCompiled({ compile, layout, cls, extra, judge, sources, allow, externals, endpoints, partial })
    unwritten = c.unwritten
    if (c.stop) return c.stop
    for (const [part, fns] of c.routes) routes.set(part, fns)
    for (const s of c.skip || []) skip.add(s)
    // Why only the tests that call written endpoints: a test that calls one that is not written cannot pass, and it is not the reader's fault yet (JUDGE.md 5.8)
    if (unwritten && unwritten.size > 0 && partial) {
      const ok = new Set(runnable(visible, unwritten).map((t) => t.id))
      scenarios = scenarios.filter((s) => ok.has(s.id))
    }
    return null
  }

  const r = await judgeSubmission(host, {
    files: sources,
    parts,
    // Why a getter: afterCompile narrows the list, and the job reads it only after that hook has run
    get scenarios() {
      return scenarios
    },
    contract: { types: judge.types || {} },
    options: { ...options, allow, routes, skip },
    afterCompile,
    skipHiddenAfterFailure: true
  })
  // The scale stages run only when every test passed, so buildResult calls this at the last step and not before (JUDGE.md 7.1); the profiles come from
  // the traces of the scenarios that just ran, so nothing runs twice
  const scaleStage = () => runScaleStage({ results: r.scenarios, visible, hidden, judge, mode, canvas, layout, lookup, onProfiles: options.onProfiles || null })
  // Why the verdict is asked to be Incomplete here and not guessed by the caller: only this function knows how many of the tests ran and which endpoints wait
  const ran = r.scenarios.filter((x) => x.status !== 'skipped').length
  const incomplete = partial && unwritten && unwritten.size > 0 ? incompleteMessage(judge, unwritten, ran, visible.length) : null
  const result = buildResult({ r, mode, visible, hidden, layout, hints: cls.hints, options, scaleStage, incomplete })
  return endpoints ? { ...result, endpoints: endpointStates(judge, visible, r.scenarios, unwritten) } : result
}

module.exports = { judgeDesign }
