'use strict'
// Why this file exists: JUDGE.md 8.10. timeline.js steps the design through the seconds of a chaos test; this decides from those seconds whether the test passed
// (errors within the limit after the allowed recovery time, queues drained by the deadline), words a failure so it names the event, the function, the part and the
// number (JUDGE.md 5.5), and turns the seconds into the compact series the page draws, in exact numbers for a Run (an estimate) and in bands for a Submit
// (JUDGE.md 7.2: profiles include the hidden scenarios, so exact figures would carry their inputs). Pure functions, no Node-only APIs.
const C = require('./constants')
const { HOT_AT, OVERLOADED_AT } = require('./simModel')
const { simulate, scenariosOf } = require('./timeline')

const T = C.CHAOS_SECONDS
const round = (v, d) => Math.round(v * 10 ** d) / 10 ** d
const pct = (v) => `${round(v * 100, 1)} %`
// the error rate a visible series calls "over" when the test sets no limit of its own: a hundredth of the requests, the default of the generic tests
const SERIES_ERROR_BAND = 0.01

// when the script's trouble starts, and when the last of it ends (an event with no `until` counts from its start: a loss that never comes back must be recovered from)
const startOf = (test) => Math.min(...test.events.map((e) => (e.at === undefined ? 0 : e.at)))
const endOf = (test) => Math.max(...test.events.map((e) => (e.until === undefined ? (e.at === undefined ? 0 : e.at) : e.until)))

// What is wrong with one simulated scenario, or null. Errors first (the requests a reader's users feel), then the backlog (the work that was promised and not done).
//   exact: a Run words the numbers, a Submit says only that a limit was passed (the figures depend on the hidden inputs the profiles include)
const problemOf = (model, sim, test, exact) => {
  const pass = test.pass || {}
  const label = sim.scenario.label
  const t0 = startOf(test)
  if (pass.maxErrorRate !== undefined) {
    const within = pass.recoverWithinS === undefined ? 0 : pass.recoverWithinS
    // Why a second before the first event also counts: errors there are not the chaos's doing but the design's (it cannot carry this traffic), and a test that
    // let them pass would let a design that is down all the time look recovered
    for (let t = 0; t < T; t++) {
      if (t >= t0 && t < t0 + within) continue
      let worst = -1
      for (let k = 0; k < sim.fnNames.length; k++) if (sim.err[k][t] > pass.maxErrorRate + 1e-9 && (worst < 0 || sim.err[k][t] > sim.err[worst][t])) worst = k
      if (worst < 0) continue
      const f = sim.analyses[t].funcs[worst]
      const rate = sim.err[worst][t]
      const c = f.culprit
      const part = c && c.part !== undefined ? c.part : null
      const why = !c ? '' : c.reason === 'path' ? '; it has no path left to a part it needs' : c.reason === 'timeout' ? '; it waits on a service that times out' : `; ${model.nameOf(part)} is over 100 % busy`
      const when = t < t0 ? `${t} s in, before anything went wrong` : `${t - t0} s after ${label}`
      const limit = exact ? `, the test allows ${pct(pass.maxErrorRate)} after ${within} s` : ', over what the test allows'
      return { kind: 'chaos_errors', fn: f.name, part: part === null ? null : model.ids[part], text: `${f.name}: ${exact ? pct(rate) : 'more than the allowed share'} of its requests fail ${when}${limit}${why}`, parts: part === null ? [] : [model.ids[part]] }
    }
  }
  if (pass.drainWithinS !== undefined) {
    const deadline = endOf(test) + pass.drainWithinS
    for (let t = Math.max(0, deadline - 1); t < T; t++) {
      let worst = -1
      for (let j = 0; j < sim.hKeys.length; j++) if (sim.hDepth[j][t] > C.CHAOS_DRAINED_AT && (worst < 0 || sim.hDepth[j][t] > sim.hDepth[worst][t])) worst = j
      if (worst < 0) continue
      const h = sim.analyses[t].handlers.find((x) => x.key === sim.hKeys[worst])
      const limit = sim.hLimit[worst][t]
      const why = sim.hBlocked[worst][t] ? '; nothing is left that can run it' : limit >= 0 ? `; ${model.nameOf(limit)} has no room left to catch up` : ''
      const text = `${h.name}: ${exact ? `${Math.round(sim.hDepth[worst][t])} messages are` : 'a backlog is'} still waiting ${pass.drainWithinS} s after ${label}${why}`
      return { kind: 'chaos_drain', fn: h.name, part: limit >= 0 ? model.ids[limit] : null, text, parts: limit >= 0 ? [model.ids[limit]] : [] }
    }
  }
  return null
}

// how bad a scenario was, to pick the one a passing test reports (its worst second of errors, then of backlog)
const severity = (sim) => {
  let e = 0
  for (const row of sim.err) for (const v of row) if (v > e) e = v
  let q = 0
  for (const row of sim.hDepth) for (const v of row) if (v > q) q = v
  return e * 1e6 + q
}

// ---- the series the page draws ----
// Exact (Run): busy as a share (1 = 100 %), queue depth in messages, latency in ms (null when the requests time out), error rate as a share.
// Bands (Submit): busy 0 under 70 %, 1 70-100 %, 2 over 100 %; queue 0 empty, 1 backlog; latency 0 within its target, 1 over it or timed out; errors 0 within the
// limit, 1 over it. Why bands, and why only for the visible tests: JUDGE.md 7.2.
const seriesOf = (model, sim, test, exact) => {
  const band = (u) => (u >= OVERLOADED_AT ? 2 : u >= HOT_AT ? 1 : 0)
  const limit = test.pass && test.pass.maxErrorRate !== undefined ? test.pass.maxErrorRate : SERIES_ERROR_BAND
  const parts = []
  for (let i = 0; i < model.n; i++) {
    const q = sim.queue.get(i)
    const peak = Math.max(...sim.busy[i])
    if (!(peak > 0) && !q) continue
    const entry = { part: model.ids[i], name: model.nameOf(i), busy: sim.busy[i].map((u) => (exact ? round(u, 3) : band(u))) }
    if (q) entry.queue = q.map((d) => (exact ? round(d, 1) : d > C.CHAOS_DRAINED_AT ? 1 : 0))
    parts.push(entry)
  }
  const functions = sim.fnNames.map((name, k) => {
    const target = sim.analyses[0].funcs[k].target
    return {
      name,
      targetMs: target,
      latency: sim.lat[k].map((ms) => (exact ? (ms === null ? null : round(ms, 1)) : ms !== null && ms <= target ? 0 : 1)),
      errorRate: sim.err[k].map((e) => (exact ? round(e, 4) : e > limit + 1e-9 ? 1 : 0))
    }
  })
  return {
    seconds: T,
    bands: !exact,
    scenario: sim.scenario.label,
    events: test.events.map((e, i) => ({ at: e.at === undefined ? 0 : e.at, until: e.until === undefined ? T : e.until, label: sim.scenario.effects[i].label })),
    traffic: sim.mults.map((m) => round(m, 3)),
    parts,
    functions
  }
}

// ---- the test ----
// Runs a chaos test (JUDGE.md 8.10): every scenario it stands for (one per part for `each_part`), each through CHAOS_SECONDS, the first that fails ends it.
//   ctx: { exact, judge, coldModel }; returns { ok, problem?, detail, series? } like the other scale tests; `series` only when the test is visible
const runChaos = (model, test, ctx) => {
  const baseMult = test.traffic && test.traffic.scale !== undefined ? test.traffic.scale : 1
  const baseView = model.pass(model.base, baseMult)
  // copies: the model's arrays are overwritten by the next pass
  const view = { util: Float64Array.from(baseView.util), cap: baseView.cap.map((c) => ({ ...c })) }
  const sc = { baseView: view, pathParts: model.onPath(model.base), coldModel: ctx.coldModel }
  const scenarios = scenariosOf(model, test, sc)
  const cache = { states: new Map(), variants: new Map(), analyses: new Map() }
  let reported = null
  let best = -1
  let failed = null
  for (const scenario of scenarios) {
    const sim = simulate(model, test, scenario, sc, cache)
    const p = problemOf(model, sim, test, ctx.exact)
    if (p) {
      failed = { p, sim }
      break
    }
    const s = severity(sim)
    if (s > best) {
      best = s
      reported = sim
    }
  }
  const sim = failed ? failed.sim : reported
  const detail = { runs: scenarios.length, ...(sim && { scenario: sim.scenario.label }) }
  const series = sim && test.hidden !== true ? seriesOf(model, sim, test, ctx.exact) : undefined
  if (failed) return { ok: false, problem: { ...failed.p, text: failed.p.text }, detail, series }
  return { ok: true, detail, series }
}

module.exports = { runChaos }
