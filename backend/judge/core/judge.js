'use strict'
// Why this file exists: JUDGE.md 5 says Run and Submit are the same code. This is that code: one function that takes
// the problem's judge, the reader's canvas and files and a mode, runs the stages in order (compile, wiring, correctness)
// and returns the verdict. It lives in core/ so the browser's Run and the server's Submit cannot differ; the host (the
// Python side) is passed in, because it is the one thing that differs between them.
const { judgeSubmission } = require('./submission')
const { buildLayout, makeAllow, ENGINE_KIND, topicMode } = require('./parts')
const { classifyParts, shapeErrors, wiringErrors } = require('./compile')
const { resolveEndpoints, routedBy } = require('./endpoints')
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
    return fn ? { ...step, sig: fn.params.map(typeOfParam), returns: fn.returns, ...(fn.http && { http: fn.http }) } : step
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
// Returns { phase, verdict, stage, message, passed, total, hiddenPassed, results, hints, errors?, failed?, described?, scale?, parts? }:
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

  // the parts the engine builds a world from: one per file in use (parts running one file are copies of one service), and the problem's outside services
  const parts = []
  for (const [stem, nodes] of layout.byStem) {
    const n = nodes[0]
    if (typeof sources[n.file] !== 'string') continue
    parts.push({ name: stem, file: n.file, kind: ENGINE_KIND[n.kind], ...(n.kind === 'schema' && { store: n.block }), ...(n.kind === 'topic' && { mode: topicMode(n.block) }) })
  }
  for (const e of judge.externals || []) parts.push({ name: e.name, kind: 'external', mock: e.mock })

  // the same rule function for the static check and for every call at run time (JUDGE.md 5.2)
  const allow = makeAllow(layout, externals)
  const functions = new Map((judge.functions || []).map((f) => [f.name, f]))
  const scenarios = [...visible, ...hidden].map((t) => ({ id: t.id, title: t.title, hidden: t.hidden === true, steps: prepareSteps(t.steps, functions) }))

  // Compile, then wiring: both need what Python read from the files, which first exists once they are compiled (each file is
  // parsed once, and the facts are shared by every check below). They end the job before any test runs.
  // Why a Map that afterCompile fills: the engine is built before the files are compiled, and only the compiled files say which function serves which
  // route (endpoints.js), so the engine is given the Map now and reads it when it runs
  const routes = new Map()
  const afterCompile = (compile) => {
    // Why problems in files no part uses are only hints: JUDGE.md 5.1 says an unused file is a hint, not an error, so a leftover
    // draft that does not parse (or a stray json.py) must not stop a design that does not use it. They are read with the others
    // (one compile, nothing run twice), taken out of the errors here, and told to the reader on the file's own hint. `compile` is
    // changed in place because the job ends on `!compile.ok` after this hook, which must now see only the used files' errors.
    const blocking = []
    for (const e of compile.errors) {
      const hint = e.file !== undefined && !cls.used.has(e.file) ? cls.hints.find((h) => h.file === e.file) : null
      if (!hint) blocking.push(e)
      else if (!hint.problem) Object.assign(hint, { problem: e.message, line: e.line, col: e.col, message: `${e.file} is not used by any part, and it has a problem (${e.message}, line ${e.line})` })
    }
    compile.errors = blocking
    compile.ok = blocking.length === 0
    const compileErrors = [...cls.errors, ...extra, ...compile.errors.map((e) => ({ code: 'compile', ...e })), ...shapeErrors(layout, compile.info, judge, sources)]
    if (compileErrors.length) return { stage: 'static', verdict: 'Compile Error', errors: compileErrors }
    const wiring = wiringErrors(layout, compile.info, judge, allow, sources, externals)
    if (wiring.length) return { stage: 'static', verdict: 'Wiring Error', errors: wiring }
    // the one answer of "which function serves create_link", handed to the run, so the run calls what the static checks accepted
    for (const [part, fns] of routedBy(resolveEndpoints(layout, compile.info, judge).served)) routes.set(part, fns)
    return null
  }

  const r = await judgeSubmission(host, {
    files: sources,
    parts,
    scenarios,
    contract: { types: judge.types || {} },
    options: { ...options, allow, routes },
    afterCompile,
    skipHiddenAfterFailure: true
  })
  // The scale stages run only when every test passed, so buildResult calls this at the last step and not before (JUDGE.md 7.1); the profiles come from
  // the traces of the scenarios that just ran, so nothing runs twice
  const scaleStage = () => runScaleStage({ results: r.scenarios, visible, hidden, judge, mode, canvas, layout, lookup, onProfiles: options.onProfiles || null })
  return buildResult({ r, mode, visible, hidden, layout, hints: cls.hints, options, scaleStage })
}

module.exports = { judgeDesign }
