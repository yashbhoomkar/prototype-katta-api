'use strict'
// Why this file exists: JUDGE.md 5.4 to 5.6 turn the correctness stage's traces into profiles, the profiles and the canvas into the scale model, the model
// into the load, stress and failure results and the review hints. Each step has its own file (profiles, scale, scaleTests, review); this is the one place that
// wires them in the order the spec fixes, so judge.js (and so Run and Submit) cannot do it two ways. Pure functions of the scenario results.
const { collect, chooseProfiles, mergeCacheFacts, hitRatios } = require('./profiles')
const { buildScale } = require('./scale')
const { runScaleTests } = require('./scaleTests')
const { reviewHints } = require('./review')
const { fileOf } = require('./parts')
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
// cold: an optional Map cache name -> factor that scales the hit ratio that cache earns (a chaos test that killed a cache node, JUDGE.md 8.10), else every cache as it is
const modelOf = ({ raws, facts, declared, canvas, layout, lookup, judge, cold }) => {
  const base = hitRatios(raws, judge.functions || [], declared.caches || {}, facts)
  const hitOf = cold && cold.size ? (fn, cache) => base(fn, cache) * (cold.has(cache) ? cold.get(cache) : 1) : base
  return buildScale({ canvas, layout, lookup, judge, raws, hitOf, declared })
}

// Runs the scale stage of JUDGE.md 5.5 for a submission whose every correctness test passed.
//   results: the scenario results (r.scenarios) in the order they ran; visible/hidden: the tests of the correctness stage (hidden is empty in Run)
//   returns { failure, scale, hints }: failure is null or { verdict, message, failed, parts }; scale is the part of the result the reader sees; hints are
//   the clamp, review and simulator hints
// Why one more model on Submit: its verdict uses the profiles of the hidden scenarios too, but the hints may only come from the visible ones (JUDGE.md 5.5)
// onProfiles: an optional callback given the chosen profiles, so scripts/hld-profiles.js can read what the reference costs (it changes nothing)
const runScaleStage = ({ results, visible, hidden, judge, mode, canvas, layout, lookup, onProfiles = null }) => {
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
  if (onProfiles) onProfiles(raws)
  // the review hints come from the visible traces only (JUDGE.md 5.5), so they are worked out here and handed in
  const review = reviewHints({ results: visibleResults, facts: V.caches, raws: V.classes, declared, judge, mode, fileOf: (name) => fileOf(layout, name) })
  return scaleFromProfiles({ raws, facts, visibleRaws: H ? V.classes : null, visibleFacts: H ? V.caches : null, declared, judge, mode, canvas, layout, lookup, tests, review })
}

// The scale stage from profiles that are already made: the code judge's (from the traces, above) and the HLD judge's (from the canvas, hld.js).
// Why one function for both: a design judged with code and the same design judged without must meet the very same load, stress and failure tests, so
// the HLD verdict can't drift from the code one.
//   visibleRaws/visibleFacts: the visible scenarios' own profiles when they differ from raws (Submit with hidden tests), for the hints; review: extra hints
const scaleFromProfiles = ({ raws, facts, visibleRaws = null, visibleFacts = null, declared, judge, mode, canvas, layout, lookup, tests, review = [] }) => {
  const common = { declared, canvas, layout, lookup, judge }
  const model = modelOf({ ...common, raws, facts })

  // Why built on demand and kept: a chaos test that kills a cache node needs the design with a lower hit ratio, which changes the profiles' miss costs, so it is a
  // second model; only a design that has such a test and such a cache ever pays for it, and each distinct set of factors is built once
  const cold = new Map()
  const coldModel = (factors) => {
    const key = [...factors].map(([k, v]) => `${k}:${v}`).sort().join(';')
    if (!cold.has(key)) cold.set(key, modelOf({ ...common, raws, facts, cold: factors }))
    return cold.get(key)
  }
  const outcome = tests.length ? runScaleTests(model, tests, { mode, judge, coldModel }) : { failure: null, tests: [], score: null, series: {} }

  // The hints. The simulator's own warnings come from one pass at the peak on the visible profiles: the model above when it holds nothing else, else a
  // second model of the visible scenarios alone. The pass is read straight away, because the next one overwrites its arrays.
  const visibleModel = visibleRaws ? modelOf({ ...common, raws: visibleRaws, facts: visibleFacts }) : model
  const peakView = visibleModel.pass(visibleModel.base, 1)
  const hints = [...visibleModel.hints, ...review, ...visibleModel.simulatorHints(peakView)]

  return {
    failure: outcome.failure,
    // Why `estimate`: Run profiles only the visible scenarios, so its exact numbers are labelled an estimate (JUDGE.md 5.4); Submit shows bands
    scale: { estimate: mode === 'run', bands: mode !== 'run', tests: outcome.tests, score: outcome.score, series: outcome.series },
    hints
  }
}

module.exports = { runScaleStage, scaleFromProfiles, scaleTestsOf }
