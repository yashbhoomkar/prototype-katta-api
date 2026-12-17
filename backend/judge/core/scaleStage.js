'use strict'
// Why this file exists: JUDGE.md 5.4 to 5.6 turn the correctness stage's traces into profiles, the profiles and the canvas into the scale model, the model
// into the load, stress and failure results and the review hints. Each step has its own file (profiles, scale, scaleTests, review); this is the one place that
// wires them in the order the spec fixes, so judge.js (and so Run and Submit) cannot do it two ways. Pure functions of the scenario results.
const { collect, chooseProfiles, mergeCacheFacts, hitRatios } = require('./profiles')
const { buildScale } = require('./scale')
const { runScaleTests } = require('./scaleTests')
const { reviewHints } = require('./review')
const { scaleOf } = require('./generic')

// The scale tests of a judge file. The full file (server) holds them as `scale`; the public one (JUDGE.md 10) holds the visible ones among
// `tests.visible`, told from the correctness tests by having no steps, and only the titles of the hidden ones, so Run works from either.
// Why `scaleOf` for the full file: a file with no `scale` array gets the generic five (JUDGE.md 8.9); the public file already holds the resolved list
const scaleTestsOf = (judge) => (judge.tests ? (judge.tests.visible || []).filter((t) => !Array.isArray(t.steps)) : scaleOf(judge))

// The first scenario result that carries what the files declared: every scenario loads the same files, so any one of them says the same
const declaredOf = (results) => {
  for (const res of results) if (res && res.declared) return res.declared
  return { handlers: [], schedules: [], caches: {}, topics: {} }
}

// The problem's own hit ratio of a profiled class, to tell which of a function's two profiles (visible, hidden) costs more (profiles.chooseProfiles):
// a handler or a schedule has none (0)
const h0Maker = (judge) => {
  const byName = new Map((judge.functions || []).map((f) => [f.name, f]))
  return (key) => {
    const f = byName.get(key)
    return f && f.hitRatio !== undefined ? f.hitRatio : 0
  }
}

// Builds the scale model of one set of profiles: the cache ratios (shared max_items and TTL, JUDGE.md 5.4) and the model itself, both worked out once
const modelOf = ({ raws, facts, declared, canvas, layout, lookup, judge }) => {
  const hitOf = hitRatios(raws, judge.functions || [], declared.caches || {}, facts)
  return buildScale({ canvas, layout, lookup, judge, raws, hitOf, declared })
}

// Runs the scale stage of JUDGE.md 5.5 for a submission whose every correctness test passed.
//   results: the scenario results (r.scenarios) in the order they ran; visible/hidden: the tests of the correctness stage (hidden is empty in Run)
//   returns { failure, scale, hints }: failure is null or { verdict, message, failed, parts }; scale is the part of the result the reader sees; hints are
//   the clamp, review and simulator hints
// Why one more model on Submit: its verdict uses the profiles of the hidden scenarios too, but the hints may only come from the visible ones (JUDGE.md 5.5)
const runScaleStage = ({ results, visible, hidden, judge, mode, canvas, layout, lookup }) => {
  const all = scaleTestsOf(judge)
  // Run holds only what the public file shows: a hidden test is never run there (it is not even in the file)
  const tests = mode === 'run' ? all.filter((t) => t.hidden !== true) : all
  const byId = new Map(results.map((s) => [s.id, s]))
  const visibleResults = visible.map((t) => byId.get(t.id)).filter(Boolean)
  const hiddenResults = hidden.map((t) => byId.get(t.id)).filter((s) => s && s.status === 'completed')
  const declared = declaredOf(visibleResults.length ? visibleResults : results)
  const V = collect(visibleResults)
  const H = hiddenResults.length ? collect(hiddenResults) : null
  const h0Of = h0Maker(judge)
  const raws = chooseProfiles(V, H, h0Of)
  const facts = mergeCacheFacts(V.caches, H && H.caches)
  const common = { declared, canvas, layout, lookup, judge }
  const model = modelOf({ ...common, raws, facts })

  const outcome = tests.length ? runScaleTests(model, tests, { mode, judge }) : { failure: null, tests: [], score: null }

  // The hints. The simulator's own warnings come from one pass at the peak on the visible profiles: the model above when it holds nothing else, else a
  // second model of the visible scenarios alone. The pass is read straight away, because the next one overwrites its arrays.
  const visibleModel = H ? modelOf({ ...common, raws: V.classes, facts: V.caches }) : model
  const peakView = visibleModel.pass(visibleModel.base, 1)
  const hints = [
    ...visibleModel.hints,
    ...reviewHints({ results: visibleResults, facts: V.caches, raws: V.classes, declared, judge, mode }),
    ...visibleModel.simulatorHints(peakView)
  ]

  return {
    failure: outcome.failure,
    // Why `estimate`: Run profiles only the visible scenarios, so its exact numbers are labelled an estimate (JUDGE.md 5.4); Submit shows bands
    scale: { estimate: mode === 'run', bands: mode !== 'run', tests: outcome.tests, score: outcome.score },
    hints
  }
}

module.exports = { runScaleStage }
