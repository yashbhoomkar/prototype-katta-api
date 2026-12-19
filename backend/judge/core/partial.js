'use strict'
// Why this file exists: a reader writes a problem's endpoints one at a time, and Run must be useful before all of them exist (JUDGE.md 5.8). Which endpoints are
// "not written" (no function serves them, or the function has no body yet), which parts the written code really uses, which errors still stop the run and which
// tests can run are all questions of the same facts, so they are answered here once for both callers: Run (judge.js) and the page's "Try an endpoint"
// (try.js). Pure functions of the layout, the facts Python read (python/_kinfo.py) and the judge file, with no Python and no Node-only APIs.
const { resolveEndpoints, routedBy } = require('./endpoints')
const { shapeErrors, wiringErrors } = require('./compile')
const { helpersOf } = require('./parts')
const { stepKind } = require('./steps')

// "POST /links" for an endpoint, the function's name for a function the problem does not serve by a route
const labelOf = (fn) => (fn.http ? `${fn.http.method} ${fn.http.path}` : fn.name)

// A problem whose every function is an endpoint (it has `http`): only those get the endpoint rules of JUDGE.md 5.8
const isHttpProblem = (judge) => (judge.functions || []).length > 0 && judge.functions.every((f) => f.http)

// The names of the contract functions that are not written: no file serves them, or the function has only a docstring, `pass` or `...` (_kinfo.py says which).
// Null when a service file did not compile, because then "not served" cannot be said (the function may be in that file).
const unwrittenOf = (judge, ep) => {
  if (ep.incomplete) return null
  return new Set((judge.functions || []).filter((f) => { const s = ep.served.get(f.name); return !s || s.empty }).map((f) => f.name))
}

// The parts that written code uses, by the facts alone: the services that serve a written endpoint, every part their files name with a literal
// (call, db, cache, publish, @on), the handlers of a topic that is used, and the schedules that run a used service; then the same for each part reached.
// Why only literal names: a name built from data cannot be read before anything runs, and the run-time checks still catch it. Returns { stems, files }.
const liveParts = (layout, info, ep, sources) => {
  const stems = new Set()
  const queue = []
  const add = (stem) => {
    if (!layout.byStem.has(stem) || stems.has(stem)) return
    stems.add(stem)
    queue.push(stem)
  }
  for (const s of ep.served.values()) if (!s.empty) add(s.stem)
  // Why a service whose file did not compile counts: it has code, and its own error is the one to show, not the errors of the parts it might use
  for (const [stem, nodes] of layout.byStem) if (nodes[0].kind === 'service' && !info[nodes[0].file] && typeof sources[nodes[0].file] === 'string') add(stem)
  const services = [...layout.byStem].filter(([, nodes]) => nodes[0].kind === 'service')
  while (queue.length) {
    const stem = queue.pop()
    const nodes = layout.byStem.get(stem)
    const facts = info[nodes[0].file]
    // Why the helpers' calls too: a helper runs as the part that imported it (JUDGE.md 3.4), so what it calls is used by the part
    const sdk = [nodes[0].file, ...helpersOf(nodes[0].file, sources)].flatMap((f) => (info[f] ? info[f].sdk : []))
    if (nodes[0].kind === 'service' && facts) for (const e of sdk) if (e.name !== null && e.op !== 'external') add(e.name)
    if (nodes[0].kind === 'topic') for (const [name, svc] of services) if ((info[svc[0].file] || { sdk: [] }).sdk.some((e) => e.op === 'on' && e.name === stem)) add(name)
  }
  for (const [stem, nodes] of layout.byStem) {
    const every = nodes[0].kind === 'schedule' && info[nodes[0].file] ? info[nodes[0].file].schedules[0] : null
    if (every && every.service !== null && stems.has(every.service)) stems.add(stem)
  }
  // Why the helpers are files of the part: an error found in one (JUDGE.md 3.4) only counts when its part is used, like the entry file's own
  return { stems, files: new Set([...stems].flatMap((s) => { const f = layout.byStem.get(s)[0].file; return [f, ...helpersOf(f, sources)] })) }
}

// the codes of the errors about what one file declares (compile.js shapeErrors), and of the wiring errors read from one file's calls: they only count for a used file
const FILE_SHAPE = new Set(['helper_declares', 'schema_shape', 'cache_shape', 'topic_shape', 'schedule_shape', 'schedule_service', 'schedule_function'])
const FILE_WIRING = new Set(['wiring_name', 'wiring_arrow'])

// Does a compile-stage error still stop a partial run? Not "an endpoint is not served", not the wrong parameters of a function with no body, and not a part
// (or the shape of a file) that no written code uses; everything else is about code that is written, and stops the run as it always did.
const stopsPartial = (e, layout, live) => {
  if (e.code === 'contract_missing' || e.empty === true) return false
  if (e.code === 'described_not_coded' || e.code === 'missing_file') {
    const node = layout.nodes.get(e.part)
    return !!node && node.stem !== null && live.stems.has(node.stem)
  }
  return !FILE_SHAPE.has(e.code) || live.files.has(e.file)
}

// the error of a function that has a file and a signature but no body, for Submit (a partial Run lets it through): it is not written
const emptyErrors = (judge, ep) =>
  (judge.functions || []).flatMap((fn) => {
    const s = ep.served.get(fn.name)
    if (!s || !s.empty) return []
    return [{ code: 'contract_empty', file: s.file, line: s.line, col: 1, message: `${labelOf(fn)} (${fn.name}) has no code yet: ${s.py} in ${s.file} has only a docstring, pass or ... in its body` }]
  })

// The checks that come once the files are compiled (JUDGE.md 5.1, 5.2), for judgeDesign and tryEndpoints. They end the job before any test runs.
//   compile, layout, cls, extra, judge, sources, allow, externals: as judge.js has them
//   endpoints: the problem's endpoints are the rules of JUDGE.md 5.8 (an lld judge of a problem with `http`); partial: a function not written does not stop the run
//   always: filter as a partial run even when every endpoint is written (the "Try an endpoint" panel, where unused parts never block)
// Returns { stop, routes, skip, unwritten, ep }: stop is the result that ends the job (a static Compile or Wiring Error) or null; routes the run's route table;
// skip the Set of part names the run does not load; unwritten the Set of names not written (null when it cannot be told).
const checkCompiled = ({ compile, layout, cls, extra, judge, sources, allow, externals, endpoints = false, partial = false, always = false }) => {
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
  // the one answer of "which function serves create_link", used by the checks below and handed to the run, so the run calls what the static checks accepted
  const ep = resolveEndpoints(layout, compile.info, judge, sources)
  const unwritten = endpoints ? unwrittenOf(judge, ep) : null
  // Why a service file that did not compile also makes it partial: its own error is the one to show, not "link_service.py is missing" for another part
  const isPartial = partial && (always || ep.incomplete || (unwritten !== null && unwritten.size > 0))
  const live = isPartial ? liveParts(layout, compile.info, ep, sources) : null
  let compileErrors = [...cls.errors, ...extra, ...compile.errors.map((e) => ({ code: 'compile', ...e })), ...shapeErrors(layout, compile.info, judge, sources)]
  if (isPartial) compileErrors = compileErrors.filter((e) => stopsPartial(e, layout, live))
  else if (endpoints) compileErrors.push(...emptyErrors(judge, ep))
  const done = { routes: new Map(), skip: null, unwritten, ep }
  if (compileErrors.length) return { ...done, stop: { stage: 'static', verdict: 'Compile Error', errors: compileErrors } }
  // Why the judge file without the functions not written: the reachability of an endpoint is only asked of a function that exists
  const written = isPartial ? { ...judge, functions: (judge.functions || []).filter((f) => !unwritten || !unwritten.has(f.name)) } : judge
  let wiring = wiringErrors(layout, compile.info, written, allow, sources, externals)
  if (isPartial) wiring = wiring.filter((e) => !FILE_WIRING.has(e.code) || e.file === undefined || live.files.has(e.file))
  if (wiring.length) return { ...done, stop: { stage: 'static', verdict: 'Wiring Error', errors: wiring } }
  // Why a function with no body is not routed: nothing calls it, and a request to it is answered before it could run
  const served = endpoints ? new Map([...ep.served].filter(([, s]) => !s.empty)) : ep.served
  for (const [part, fns] of routedBy(served)) done.routes.set(part, fns)
  if (isPartial) done.skip = new Set([...layout.byStem.keys()].filter((s) => !live.stems.has(s)))
  return { ...done, stop: null }
}

// the names of the contract functions a test calls (a `call`, or the query of an `expect_query`)
const callsOf = (test) =>
  new Set(
    test.steps.flatMap((s) => {
      const kind = stepKind(s).kind
      return kind === 'call' ? [s.call] : kind === 'expect_query' ? [s.expect_query] : []
    })
  )

// the tests of a partial run that can run: those that call written endpoints only
const runnable = (tests, unwritten) => tests.filter((t) => ![...callsOf(t)].some((name) => unwritten.has(name)))

// did this test's result pass (JUDGE.md 5.3 and 5.2)?
const passedTest = (res) => !!res && res.status === 'completed' && !(res.violations && res.violations.length)

// What each endpoint stands at (JUDGE.md 5.8), from the visible tests only: hidden tests never reach this list, so the page cannot learn anything of them (JUDGE.md 7.2).
// A test counts for every endpoint it calls. A test that did not run counts in `total` and not in `passed`; it makes a written endpoint 'not_tested' only when none of
// its tests ran. A written endpoint 'failed' when a test that ran did not pass, else 'passed'.
//   results: the scenario results of the run (by id), unwritten: Set of names or null when not known (the files did not compile)
const endpointStates = (judge, visible, results, unwritten) => {
  const byId = new Map(results.map((r) => [r.id, r]))
  return (judge.functions || []).map((fn) => {
    const tests = visible.filter((t) => callsOf(t).has(fn.name))
    const ran = tests.map((t) => byId.get(t.id)).filter((r) => r && r.status !== 'skipped')
    const passed = ran.filter(passedTest).length
    const base = { name: fn.name, method: fn.http ? fn.http.method : null, path: fn.http ? fn.http.path : null }
    if (unwritten && unwritten.has(fn.name)) return { ...base, state: 'not_written', passed: 0, total: tests.length }
    const state = ran.length === 0 ? 'not_tested' : passed < ran.length ? 'failed' : 'passed'
    return { ...base, state, passed, total: tests.length }
  })
}

// what the verdict of a partial run says: which endpoints wait, and how many of the tests that could run did
const incompleteMessage = (judge, unwritten, ran, total) => {
  const names = (judge.functions || []).filter((f) => unwritten.has(f.name)).map(labelOf)
  const tests = ran === 0 ? 'no test could run yet' : `the ${ran} of ${total} tests that use only written endpoints passed`
  return `not finished: ${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} not written yet; ${tests}`
}

module.exports = { isHttpProblem, unwrittenOf, liveParts, checkCompiled, callsOf, runnable, endpointStates, incompleteMessage, labelOf }
