'use strict'
// The three scale tests (load, stress, failure; JUDGE.md 5.5, 8.3): turns a pass of the scale model into "Doesn't Scale" or "Not Fault Tolerant" with a message naming the function, part and number.
// Also fixes how much a Submit may show (bands, because profiles include hidden scenarios). Used by scaleStage.js; busyBand and bandOf are also used by the unit tests.
const C = require('./constants')
const { HOT_AT, OVERLOADED_AT } = require('./simModel')
const { SINK } = require('./scale')
const { runChaos } = require('./chaosTests')

// how busy a part is, in the bands a Submit shows (JUDGE.md 5.5)
const busyBand = (u) => (u >= OVERLOADED_AT ? 'over 100 %' : u >= HOT_AT ? '70-100 %' : 'under 70 %')
// rounds a figure shown to the reader, so a message never prints 1.2000000000000002
const round = (v, d) => Math.round(v * 10 ** d) / 10 ** d
// the traffic of a test in words: the peak, or a multiple of it
const when = (scale) => (scale === 1 ? 'the peak' : `${round(scale, 2)} x the peak`)
// the largest of the fixed headroom bands that a measured headroom reaches (JUDGE.md 5.5); 0 when it does not reach the first
// Why a 0.5 % allowance: the search stops within half a percent of the true limit, so a design that holds exactly 2 x must not be told 1.5 x
const HEADROOM_BANDS_DESC = [...C.HEADROOM_BANDS].sort((a, b) => b - a)
const bandOf = (m) => HEADROOM_BANDS_DESC.find((b) => b <= m * 1.005) || 0

// A part's name for a message, and what the wrong target is called when a path is missing
const targetWord = (model, stem) => (stem === SINK ? 'an outside service' : stem)

// What is wrong with a design at one pass, or null (JUDGE.md 5.5 "load checks": no part overloaded, every function within its latency target, no queue backlog
// unless the test allows it, and every function has a path). One problem, the most basic first: a missing path, then a backlog nobody consumes, then an overloaded
// part (the busiest), then a function over its latency target. exact: a Run shows the numbers (an estimate), a Submit only the bands.
//   returns { kind, fn, part?, text, ... } where text is the message without the "at the peak" part, and `at` says where in the design it is
const problemOf = (model, view, { allowBacklog, scale, exact, judge }) => {
  const variant = view.variant
  const say = when(scale)
  // a contract function whose profile reaches a part that cannot be reached, or whose clients cannot reach it: no path
  for (const K of model.classes) {
    const V = variant.visits[K.index]
    if (K.kind === 'call' && V.noPath.length) {
      const m = V.noPath[0]
      const from = m.entry ? 'its client' : model.nameOf(m.from)
      return { kind: 'no_path', fn: K.name, text: `${K.name} has no path from ${from} to ${targetWord(model, m.stem)}`, parts: m.entry ? [] : [model.ids[m.from]] }
    }
  }
  if (!allowBacklog) {
    for (const K of model.classes) {
      if (K.kind !== 'handler' || !(K.a + K.b * view.mult > 0)) continue
      const m = variant.visits[K.index].noPath.find((x) => x.entry)
      if (m) return { kind: 'backlog', fn: K.name, text: `messages for ${K.name} are not consumed: no part is left to run it, so they pile up` }
    }
  }
  const over = model.overloaded(view, allowBacklog)
  if (over.length) {
    let worst = over[0]
    for (const i of over) if (view.util[i] > view.util[worst]) worst = i
    const fn = model.blame(view, worst)
    const busy = exact ? `${Math.round(view.util[worst] * 100)} % busy` : `${busyBand(view.util[worst])} busy`
    return { kind: 'overload', fn, part: model.ids[worst], node: worst, side: model.sideOf(view, worst), text: `${fn ? `${fn}: ` : ''}${model.nameOf(worst)} is ${busy} at ${say}`, parts: [model.ids[worst]] }
  }
  if (view.latencyMs) {
    for (const f of judge.functions) {
      const ms = view.latencyMs.get(f.name)
      if (ms === null || ms === undefined || ms > f.latencyMs) {
        // Why a Submit says only "over": the figure depends on the hidden inputs the profile includes (JUDGE.md 5.5)
        const text = exact && ms !== null && ms !== undefined ? `${f.name} takes about ${round(ms, 1)} ms at ${say}, over its target of ${f.latencyMs} ms` : `${f.name} is over its latency target of ${f.latencyMs} ms at ${say}`
        return { kind: 'latency', fn: f.name, text }
      }
    }
  }
  return null
}

// the details of a pass a visible test may show: every part that carries load with how busy it is, and every function's latency against its target.
// A Run shows the numbers (labelled an estimate by the caller); a Submit shows the bands only (JUDGE.md 5.5).
const detailOf = (model, view, judge, exact) => {
  const parts = []
  for (let i = 0; i < model.n; i++) {
    if (!view.variant.alive[i] || !(view.inR[i] + view.inW[i] > 0)) continue
    const entry = { part: model.ids[i], name: model.nameOf(i), band: busyBand(view.util[i]) }
    if (exact) entry.busy = round(view.util[i], 3)
    parts.push(entry)
  }
  const functions = []
  if (view.latencyMs) {
    for (const f of judge.functions) {
      const ms = view.latencyMs.get(f.name)
      const entry = { name: f.name, targetMs: f.latencyMs, within: ms !== null && ms !== undefined && ms <= f.latencyMs }
      if (exact && ms !== null && ms !== undefined) entry.latencyMs = round(ms, 1)
      functions.push(entry)
    }
  }
  return { parts, functions }
}

// ---- load ----
const runLoad = (model, test, ctx) => {
  const view = model.pass(model.base, test.scale, { latency: true, allowBacklog: test.allowBacklog === true })
  const p = problemOf(model, view, { allowBacklog: test.allowBacklog === true, scale: test.scale, exact: ctx.exact, judge: ctx.judge })
  const detail = test.hidden ? {} : detailOf(model, view, ctx.judge, ctx.exact)
  return { ok: !p, problem: p, detail: { scale: test.scale, ...detail } }
}

// ---- stress ----
// Binary search between the peak and STRESS_MAX x the peak in at most STRESS_RUNS passes (JUDGE.md 5.5): the first pass is the peak itself, the second the top of
// the range (a design that holds it is "at least 100 x"), the rest halve the range in ratio (traffic is multiplicative, so the middle is the geometric one), and the
// last is the test's own minHeadroom, so the verdict is decided by one exact pass and never by where the search happened to stop.
const runStress = (model, test, ctx) => {
  let runs = 0
  let breaking = null
  // one pass of the stress search at multiplier m: does the design hold, and which part breaks first if not
  const ok = (m) => {
    runs += 1
    const view = model.pass(model.base, m)
    const over = model.overloaded(view, false)
    // the part that breaks first at this multiplier, kept for the message (read now: the next pass overwrites the arrays)
    if (over.length) {
      let worst = over[0]
      for (const i of over) if (view.util[i] > view.util[worst]) worst = i
      breaking = { node: worst, side: model.sideOf(view, worst), fn: model.blame(view, worst), util: view.util[worst], at: m }
    }
    return over.length === 0
  }
  const noPath = model.classes.find((K) => K.kind === 'call' && model.base.visits[K.index].noPath.length)
  if (noPath) {
    // no path at all: the load test's wording, because nothing can be measured
    const view = model.pass(model.base, 1, { latency: true })
    const p = problemOf(model, view, { allowBacklog: false, scale: 1, exact: ctx.exact, judge: ctx.judge })
    return { ok: false, problem: p, detail: { headroom: 0 }, m: 0 }
  }
  let m
  let atLeastMax = false
  if (!ok(1)) {
    m = 0
  } else if (ok(C.STRESS_MAX)) {
    m = C.STRESS_MAX
    atLeastMax = true
    breaking = null
  } else {
    let lo = 1
    let hi = C.STRESS_MAX
    // one run is kept for the minHeadroom check below
    while (runs < C.STRESS_RUNS - 1 && hi / lo > 1.005) {
      const mid = Math.sqrt(lo * hi)
      if (ok(mid)) lo = mid
      else hi = mid
    }
    m = lo
  }
  // The verdict is one exact pass at the test's own headroom when the search could not settle it (the search stops within half a percent of the limit)
  const need = test.minHeadroom
  let passes
  if (m === 0) passes = false
  else if (atLeastMax || m >= need) passes = true
  else {
    const saved = breaking
    passes = runs < C.STRESS_RUNS ? ok(need) : false
    if (passes) {
      m = Math.max(m, need)
      breaking = saved
    }
  }
  // what breaks first: the part that was over at the smallest multiplier that failed (the last failing pass the search made)
  const first = breaking
  const band = bandOf(m)
  const exactM = round(m, 2)
  const peak = ctx.judge.traffic.peakRps
  const detail = {
    headroom: ctx.exact ? exactM : band,
    maxRps: Math.round((ctx.exact ? m : band) * peak),
    atLeastMax,
    firstToBreak: first ? { part: model.ids[first.node], name: model.nameOf(first.node), side: first.side } : null,
  }
  if (passes) return { ok: true, detail, m, band, first }
  // requests a second with thousands separators, the same in every locale
  const fmtRps = (v) => Math.round(v).toLocaleString('en-US')
  const holds = ctx.exact ? `${exactM} x the peak (${fmtRps(m * peak)} requests a second)` : band > 0 ? `${band} x the peak (${fmtRps(band * peak)} requests a second)` : 'less than the peak'
  const brk = first ? `; first to break: ${model.nameOf(first.node)}${first.side ? ` (${first.side})` : ''}${first.fn ? `, for ${first.fn}` : ''}` : ''
  const busy = first ? (ctx.exact ? `${Math.round(first.util * 100)} % busy` : 'over 100 % busy') : ''
  const text = m < 1
    ? `${first && first.fn ? `${first.fn}: ` : ''}${first ? model.nameOf(first.node) : 'a part'} is ${busy} at the peak`
    : `the design holds ${holds}, the test needs ${need} x${brk}`
  return { ok: false, problem: { kind: 'stress', fn: first ? first.fn : null, part: first ? model.ids[first.node] : null, text, parts: first ? [model.ids[first.node]] : [] }, detail, m, band, first }
}

// ---- failure ----
// The variants a failure test runs (JUDGE.md 5.5): each_part loses one unit of every part on a request path that has units (or the whole part when it has one),
// each_zone loses every part of a zone. `what` says it in the message.
const failureVariants = (model, test) => {
  const list = []
  const baseView = model.pass(model.base, test.scale)
  const path = new Set(model.onPath(model.base))
  if (test.remove === 'each_zone') {
    for (const z of model.zones()) {
      if (!z.parts.some((i) => path.has(i))) continue
      // when no zone holds a part, the plain advice replaces the usual text: "the whole design is down" does not tell a reader what a zone needs
      let text
      if (z.noZoneHolds) {
        const first = z.parts.find((i) => path.has(i) && model.spec[i].role === 'compute') ?? z.parts.find((i) => path.has(i))
        text = `no zone holds a copy of ${model.nameOf(first)}: draw two zones and put a copy of each part in each`
      }
      list.push({ make: () => model.makeVariant(z.parts), what: `${z.name} is down`, text, parts: z.parts.map((i) => model.ids[i]) })
    }
    return list
  }
  for (const i of model.onPath(model.base)) {
    const loss = model.lossOf(i, baseView)
    if (!loss) continue
    const name = model.nameOf(i)
    if (loss.whole) list.push({ make: () => model.makeVariant([i]), what: `${name} is removed (it has no second unit)`, name, parts: [model.ids[i]] })
    // a lost unit changes no route, so it reuses the design's visits and only changes the part's settings
    else list.push({ make: () => ({ ...model.base, patch: new Map([[i, loss.patch]]) }), what: `one ${loss.word} of ${name} is lost`, name, parts: [model.ids[i]] })
  }
  return list
}

// the failure test: the design with a part (or a zone) removed must still hold the traffic of the test
// Why each_part runs on after the first failure: the loop over the parts is done anyway, so naming every weak part costs no extra simulation and saves the reader one
// Run per weak part (19-FIRST-USER-TEST.md pain point 4). A zone test keeps stopping at the first zone: its zones overlap, so one list of "weak" zones says little.
const runFailure = (model, test, ctx) => {
  const variants = failureVariants(model, test)
  const all = test.remove !== 'each_zone'
  const detail = { scale: test.scale, runs: variants.length }
  // the failing runs, in canvas order (the order onPath gives the variants)
  const weak = []
  for (const v of variants) {
    const variant = v.make()
    const view = model.pass(variant, test.scale, { latency: true })
    const p = problemOf(model, view, { allowBacklog: false, scale: test.scale, exact: ctx.exact, judge: ctx.judge })
    if (!p) continue
    weak.push({ v, p })
    if (!all) break
  }
  if (!weak.length) return { ok: true, detail }
  const { v, p } = weak[0]
  let text = v.text || `${p.text} when ${v.what}`
  // Why the first part's sentence stays and the others are only named: it is the detail the reader already knows, and the rest is the list they need before the next Run
  if (weak.length > 1) {
    const names = weak.map((w) => w.v.name).join(', ')
    const fns = [...new Set(weak.map((w) => w.p.fn).filter(Boolean))]
    text += `. Every part whose loss breaks the design: ${names} (each one alone ${fns.length ? `stops ${fns.join(', ')}` : 'breaks it'})`
  }
  // Why a Set: a part can come back as the blamed part of another variant's failure, and the canvas highlights each part once
  const parts = [...new Set(weak.flatMap((w) => [...(w.p.parts || []), ...w.v.parts]))]
  return { ok: false, problem: { ...p, text, parts }, detail }
}

// What differs between the kinds of scale test, in one place: how it runs, the verdict its failure gives (JUDGE.md 7.1: Doesn't Scale is load and stress, Not
// Fault Tolerant is failure and chaos) and where it sits in the order (load and stress first, then failure, then chaos: the cheaper snapshot of a lost part is
// told before the timeline of a chaos test). A new kind is one line here.
const KINDS = {
  load: { run: runLoad, verdict: "Doesn't Scale", rank: 0 },
  stress: { run: runStress, verdict: "Doesn't Scale", rank: 0 },
  failure: { run: runFailure, verdict: 'Not Fault Tolerant', rank: 1 },
  chaos: { run: runChaos, verdict: 'Not Fault Tolerant', rank: 2 }
}
// Why a default and Object.hasOwn: a kind the table does not name (a judge file is checked when it loads, so none should reach here) keeps behaving as it always
// did, as a failure test with the load verdict, and a name such as "constructor" must not find a function on Object.prototype
const UNKNOWN_KIND = { run: runFailure, verdict: "Doesn't Scale", rank: 0 }
// looks the kind up with hasOwn, so an unknown or odd name falls to the load verdict instead of finding something on Object.prototype
const kindOf = (t) => (Object.hasOwn(KINDS, t.kind) ? KINDS[t.kind] : UNKNOWN_KIND)

// Runs the scale tests in the order of JUDGE.md 7.1: the load and stress tests first (Doesn't Scale), then the failure tests (Not Fault Tolerant), visible before
// hidden in each; the first test that fails ends the stage and the ones after it are skipped (a hidden test is not run once something before it failed,
// as in the correctness stage). Returns { failure, tests, score }:
//   failure: null, or { verdict, message, failed: { id, title, hidden }, parts }; tests: one result per test (a hidden one shows only its status and title)
//   mode: 'run' shows exact numbers (an estimate), 'submit' shows bands; coldModel(Map stem -> factor): the same design with those caches' hit ratios scaled,
//   for the chaos tests (JUDGE.md 8.10), memoised by the caller
// Why chaos is last: it is the same verdict as a failure test (Not Fault Tolerant) but asks more (a timeline), so the cheaper snapshot of a lost part is told first
const runScaleTests = (model, tests, { mode, judge, coldModel }) => {
  const exact = mode === 'run'
  const ctx = { exact, judge, coldModel }
  // a message names a test by its title, or its id when it has none
  const titleOf = (t) => t.title || t.id
  // Why a copy: sort works in place and the caller's list must keep the file's order; the sort is stable, so tests of one rank keep the file's order
  const order = [...tests].sort((a, b) => kindOf(a).rank - kindOf(b).rank)
  const series = {}
  const results = []
  let failure = null
  let score = null
  for (const t of order) {
    const base = { id: t.id, title: titleOf(t), kind: t.kind, hidden: t.hidden === true, group: t.group || 'problem' }
    if (failure) {
      results.push({ ...base, status: 'skipped' })
      continue
    }
    const { run, verdict } = kindOf(t)
    const r = run(model, t, ctx)
    const visibleDetail = t.hidden === true ? {} : r.detail
    // the seconds a chaos test ran, for the page's metrics panel: only a visible test has any (JUDGE.md 7.2)
    if (r.series && t.hidden !== true) series[t.id] = r.series
    if (r.ok) {
      results.push({ ...base, status: 'passed', ...visibleDetail })
      if (t.kind === 'stress' && !score) {
        score = { headroom: exact ? round(r.m, 2) : r.band, maxRps: r.detail.maxRps, atLeastMax: r.detail.atLeastMax, firstToBreak: r.detail.firstToBreak }
      }
    } else {
      const p = r.problem
      results.push({ ...base, status: 'failed', message: p.text, ...visibleDetail })
      failure = { verdict, message: p.text, failed: { id: t.id, title: titleOf(t), hidden: t.hidden === true, group: t.group || 'problem' }, parts: p.parts || [] }
    }
  }
  return { failure, tests: results, score, series }
}

module.exports = { runScaleTests, busyBand, bandOf }
