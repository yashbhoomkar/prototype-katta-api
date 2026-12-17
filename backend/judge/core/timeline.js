'use strict'
// Why this file exists: JUDGE.md 8.10. The scale tests of 5.5 are snapshots (one pass at one traffic), so they cannot say how a design behaves while something
// goes wrong and afterwards: how long requests fail, whether a queue that fell behind ever catches up, what a cache that lost a node does to the database behind
// it. This is the same model (scale.js, whose capacity, busy and latency rules are simModel.js) stepped through CHAOS_SECONDS simulated seconds, each second
// routing that second's traffic with the parts as the events have left them, and carrying queue backlogs from one second to the next. It adds no capacity rule of its
// own: a second is one `pass` of the model, and what is new here is only the clock, the events and the backlog. Pure functions, no Node-only APIs.
//
// Cost (JUDGE.md 5.5 "compute profiles once"): the model's profiles and visits are built once; a state of the design (which events are on) is routed once and a
// (state, traffic) analysis is worked out once and shared by every second that has it, so a flat-traffic run costs a few passes, not 60.
const C = require('./constants')

const T = C.CHAOS_SECONDS
// the roles an event never removes or slows: clients and schedulers start the traffic, outside services belong to the problem (JUDGE.md 5.5 "failure")
const UNTOUCHED = new Set(['source', 'sink'])
const round = (v, d) => Math.round(v * 10 ** d) / 10 ** d

// ---- traffic ----
// The traffic multiplier (1 = the peak) of simulated second t, from the test's `traffic` shape: flat (`scale`), ramp (`from` to `to` over the whole run) or spike
// (`scale`, times `by` for `for` seconds from `at`). Why the middle of the second for a ramp: a second's traffic is its average, not its start.
const trafficAt = (shape, t) => {
  const s = shape || { shape: 'flat' }
  const base = s.scale === undefined ? 1 : s.scale
  if (s.shape === 'ramp') return s.from + ((s.to - s.from) * (t + 0.5)) / T
  if (s.shape === 'spike') return t >= s.at && t < s.at + (s.for === undefined ? 10 : s.for) ? base * (s.by === undefined ? 2 : s.by) : base
  return base
}

// ---- events -> effects ----
// What one script event does to the design, as data the states below can add up: removed parts, settings that lose a unit, factors that slow a part, a part that
// went cold, an outside service that times out, arrows that are down. `sig` says the same effect twice is the same state (so it is routed once).
//   ctx: { baseView, pathParts, coldModel }; each: the part an `each_part` event stands for in this scenario, or null
// Returns { parts, zone }: the part indexes the target names, and whether it named a zone (a kill of a zone takes every part of it, like a zone failure test)
const resolveTargets = (model, target, ctx, each) => {
  if (target === 'each_part') return { parts: each === null ? [] : [each], zone: false }
  const byId = model.idx.get(target)
  if (byId !== undefined) return { parts: [byId], zone: false }
  const named = []
  for (let i = 0; i < model.n; i++) if (model.nameOf(i) === target) named.push(i)
  if (named.length) return { parts: named, zone: false }
  // a zone, by its id or its label
  const z = zoneOf(model, target)
  if (z !== undefined) return { parts: model.zoneIdOf.map((id, i) => (id === z && !UNTOUCHED.has(model.role[i]) ? i : -1)).filter((i) => i >= 0), zone: true }
  // "busiest_<role or block>": the part of that kind that is busiest in the design at the test's base traffic (a store, a cache, a server)
  const busiest = /^busiest_(.+)$/.exec(target)
  const kind = busiest ? busiest[1] : target
  const matches = ctx.pathParts.filter((i) => model.role[i] === kind || model.spec[i].block === kind)
  if (!busiest) return { parts: matches, zone: false }
  let best = -1
  for (const i of matches) if (best < 0 || ctx.baseView.util[i] > ctx.baseView.util[best]) best = i
  return { parts: best < 0 ? [] : [best], zone: false }
}
// the id of the zone a target names (its id or its label), or undefined
const zoneOf = (model, target) => [...new Set(model.zoneIdOf)].find((z) => z !== null && (z === target || model.zoneName(z) === `zone "${target}"`))

const effectOf = (model, ev, ctx, each) => {
  const at = ev.at === undefined ? 0 : ev.at
  const until = ev.until === undefined ? T : ev.until
  const fx = { at, until, kind: ev.kind, removed: [], patch: new Map(), cold: new Map(), slow: new Map(), ext: null, cut: null, label: '', sig: '' }
  if (ev.kind === 'timeout') {
    fx.ext = ev.target
    fx.label = `${ev.target} times out`
    fx.sig = `t:${ev.target}`
    return fx
  }
  if (ev.kind === 'split') {
    // arrows between two parts drawn in different zones; a zone target only those that touch that zone (parts outside every zone are not cut: a design with no zones has nothing to split)
    const only = ev.target && ev.target !== 'each_zone' ? zoneOf(model, ev.target) : undefined
    fx.cut = (u, h) => {
      const zu = model.zoneIdOf[u]
      const zh = model.zoneIdOf[h]
      return zu !== null && zh !== null && zu !== zh && (only === undefined || zu === only || zh === only)
    }
    fx.label = only !== undefined ? `${model.zoneName(only)} is cut off from the other zones` : 'the zones are cut off from each other'
    fx.sig = `s:${only === undefined ? '*' : only}`
    return fx
  }
  const { parts, zone } = resolveTargets(model, ev.target, ctx, each)
  const names = parts.map((i) => model.nameOf(i))
  if (ev.kind === 'slow') {
    for (const i of parts) if (!UNTOUCHED.has(model.role[i])) fx.slow.set(i, ev.factor)
    fx.label = `${names.join(', ')} is ${ev.factor} x slower`
    fx.sig = `w:${[...fx.slow.keys()].join(',')}:${ev.factor}`
    return fx
  }
  // kill: the same unit rules as a failure test (scale.js lossOf); a zone loses every part of it
  const words = []
  for (const i of parts) {
    const loss = model.lossOf(i, ctx.baseView)
    if (zone) fx.removed.push(i)
    else if (!loss) continue
    else if (model.role[i] === 'cache') {
      // Why a cache is not removed: a dead cache node does not make its requests fail, it makes them miss, so they fall through to the store behind it. The part
      // stays (an empty one), loses the unit if it has a spare, and the hit ratio falls by that unit's share of the keys, which is what the store feels
      const have = ctx.baseView.cap[i].instances === null ? model.props[i][model.spec[i].model.units] : ctx.baseView.cap[i].instances
      if (loss.whole) fx.cold.set(model.lay[i].stem, 0)
      else {
        fx.patch.set(i, loss.patch)
        fx.cold.set(model.lay[i].stem, (have - 1) / have)
      }
      words.push(loss.whole ? model.nameOf(i) : `one ${loss.word} of ${model.nameOf(i)}`)
    } else if (loss.whole) {
      fx.removed.push(i)
      words.push(model.nameOf(i))
    } else {
      fx.patch.set(i, loss.patch)
      words.push(`one ${loss.word} of ${model.nameOf(i)}`)
    }
  }
  fx.label = zone ? `${ev.target} is down` : words.length ? `${words.join(', ')} is killed` : 'nothing is killed'
  fx.sig = `k:${fx.removed.join(',')}:${[...fx.patch].map(([i, p]) => `${i}=${JSON.stringify(p)}`).join(';')}:${[...fx.cold].join(';')}`
  return fx
}

// the scenarios of a test: one per part for an `each_part` event (the other events as written), else the one
const scenariosOf = (model, test, ctx) => {
  const each = test.events.some((e) => e.target === 'each_part')
  let list = [null]
  if (each) {
    // the parts on a request path that the event can touch: a kill needs a unit to lose (or a cache), a slow any part that is not a client or an outside service
    const kills = test.events.some((e) => e.target === 'each_part' && e.kind === 'kill')
    list = ctx.pathParts.filter((i) => (kills ? model.lossOf(i, ctx.baseView) !== null : !UNTOUCHED.has(model.role[i])))
  }
  return list.map((each) => {
    const effects = test.events.map((ev) => effectOf(model, ev, ctx, each))
    return { each, effects, label: effects.map((e) => e.label).join(' and ') }
  })
}

// ---- states ----
// The design at one moment: the effects that are on (and the cold ones, which outlast their kill by CHAOS_WARMUP_S) added up into one variant of the model.
const stateKeyAt = (effects, t) => {
  const on = effects.filter((e) => t >= e.at && t < e.until)
  const cold = effects.filter((e) => e.cold.size && t >= e.at && t < e.until + C.CHAOS_WARMUP_S)
  return { on, cold, key: `${on.map((e) => e.sig).join('+')}|${cold.map((e) => e.sig).join('+')}` }
}

// the analysis of one (state, traffic): everything a second needs that does not depend on the backlog, so seconds that share them share the work
const analyse = (model, variant, state, mult, n) => {
  const view = model.pass(variant, mult, { latency: true, allowBacklog: true, slow: state.slow })
  const us = new Float64Array(n) // busy from the requests that wait for an answer
  const ua = new Float64Array(n) // busy from the work behind queues, at the rate it arrives
  const util = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    if (!(view.inR[i] + view.inW[i] > 0)) continue
    us[i] = model.syncUtil(view, i)
    util[i] = view.util[i]
    ua[i] = Math.max(0, util[i] - us[i])
  }
  const funcs = []
  const handlers = []
  for (const K of model.classes) {
    const V = variant.visits[K.index]
    if (K.kind === 'call') {
      // Why this error rule: a part serving all it can (capacity) turns the excess away, so a request that touches a part busy over 100 % fails with the share it
      // cannot serve (1 - 1 / busy); a run touches a part with the chance of its visits (at most 1). The function succeeds when none of its parts fails it.
      let ok = V.noPath.length ? 0 : 1
      let culprit = V.noPath.length ? { reason: 'path' } : null
      let worst = 1
      if (ok) {
        for (let j = 0; j < V.node.length; j++) {
          const i = V.node[j]
          if (model.role[i] === 'sink' || !(us[i] > 1)) continue
          const s = 1 / us[i]
          ok *= 1 - Math.min(1, V.r[j] + V.w[j]) * (1 - s)
          if (s < worst) {
            worst = s
            culprit = { reason: 'busy', part: i }
          }
        }
        // an outside service that times out fails the calls to it, so a function that calls it fails with the share of its runs that do
        let timed = 0
        for (const e of K.events) if (e.t === 'external' && state.ext.has(e.target)) timed += e.w
        if (timed > 0) {
          ok *= 1 - Math.min(1, timed)
          if (!culprit || 1 - Math.min(1, timed) < worst) culprit = { reason: 'timeout' }
        }
      }
      const ms = view.latencyMs.get(K.name)
      funcs.push({ name: K.name, err: 1 - ok, ms: ms === undefined ? null : ms, culprit, target: K.fn.latencyMs })
    } else if (K.kind === 'handler') {
      const R = K.a + K.b * mult
      let blocked = V.noPath.length > 0
      for (const e of K.events) if (e.t === 'external' && state.ext.has(e.target) && e.w > 0) blocked = true
      // Why spare / async busy: requests are served first and the queue's work uses what is left (a queue lags instead of slowing the request path), so the
      // handlers can run at spare / (their own busy) times the rate they arrive; above 1 the backlog shrinks, below 1 it grows
      let g = Infinity
      let limit = -1
      const at = []
      for (let j = 0; j < V.node.length; j++) {
        const i = V.node[j]
        if (model.role[i] === 'sink' || !(V.r[j] + V.w[j] > 0)) continue
        at.push({ i, load: R * (V.r[j] + V.w[j]) })
        if (!(ua[i] > 1e-12)) continue
        const gi = Math.max(0, 1 - us[i]) / ua[i]
        if (gi < g) {
          g = gi
          limit = i
        }
      }
      if (blocked) {
        g = 0
        limit = -1
      }
      handlers.push({ key: K.key, name: K.name, R, g, limit, blocked, at })
    }
  }
  return { us, ua, funcs, handlers, util }
}

// ---- the run ----
// One scenario through CHAOS_SECONDS. cache: { states, variants, analyses } kept for the whole test, so the scenarios of an `each_part` test share their work.
const simulate = (model, test, scenario, ctx, cache) => {
  const n = model.n
  const mults = Array.from({ length: T }, (_, t) => trafficAt(test.traffic, t))
  const hKeys = model.classes.filter((K) => K.kind === 'handler').map((K) => K.key)
  const depth = new Float64Array(hKeys.length)
  const hIndex = new Map(hKeys.map((k, j) => [k, j]))
  const busy = Array.from({ length: n }, () => new Array(T).fill(0))
  const queue = new Map() // part -> depth per second, for the parts that hold a topic
  const fnNames = model.classes.filter((K) => K.kind === 'call').map((K) => K.name)
  const err = fnNames.map(() => new Array(T).fill(0))
  const lat = fnNames.map(() => new Array(T).fill(null))
  const hDepth = hKeys.map(() => new Array(T).fill(0))
  const hLimit = hKeys.map(() => new Array(T).fill(-1))
  const hBlocked = hKeys.map(() => new Array(T).fill(false))
  const analyses = []
  const handlerParts = model.classes.filter((K) => K.kind === 'handler').map((K) => {
    const set = new Set()
    for (const t of K.topics) for (const i of model.topicParts(t.topic)) set.add(i)
    return [...set]
  })
  for (let t = 0; t < T; t++) {
    const st = stateKeyAt(scenario.effects, t)
    let state = cache.states.get(st.key)
    if (!state) {
      state = { removed: new Set(), patch: new Map(), slow: null, ext: new Set(), cuts: [], cold: new Map() }
      for (const e of st.on) {
        for (const i of e.removed) state.removed.add(i)
        for (const [i, p] of e.patch) state.patch.set(i, p)
        for (const [i, f] of e.slow) {
          if (!state.slow) state.slow = new Float64Array(n).fill(1)
          state.slow[i] *= f
        }
        if (e.ext) state.ext.add(e.ext)
        if (e.cut) state.cuts.push(e.cut)
      }
      for (const e of st.cold) for (const [stem, f] of e.cold) state.cold.set(stem, (state.cold.has(stem) ? state.cold.get(stem) : 1) * f)
      // a cache that is not killed any more keeps its unit back at once (the patch is off), only its keys are cold: the patch lives in `on`, the hit ratio in `cold`
      state.model = state.cold.size && ctx.coldModel ? ctx.coldModel(state.cold) : model
      state.vkey = `${[...state.cold].join(';')}|${[...state.removed].sort().join(',')}|${[...state.patch].map(([i, p]) => `${i}=${JSON.stringify(p)}`).join(';')}|${st.on.filter((e) => e.cut).map((e) => e.sig).join(',')}`
      cache.states.set(st.key, state)
    }
    let variant = cache.variants.get(state.vkey)
    if (!variant) {
      const m = state.model
      const cut = state.cuts.length ? (u, h) => state.cuts.some((f) => f(u, h)) : null
      variant = state.removed.size || cut ? m.makeVariant([...state.removed], state.patch, cut) : { ...m.base, patch: state.patch }
      cache.variants.set(state.vkey, variant)
    }
    const akey = `${st.key}#${round(mults[t], 9)}`
    let an = cache.analyses.get(akey)
    if (!an) {
      an = analyse(state.model, variant, state, mults[t], n)
      // the analysis of the cold model names its handlers by key too, so they line up with the base model's
      cache.analyses.set(akey, an)
    }
    analyses.push(an)
    // functions
    an.funcs.forEach((f, k) => {
      err[k][t] = f.err
      lat[k][t] = f.ms
    })
    // queues: arrivals plus what was waiting, served up to the handlers' capacity this second
    const ratio = new Float64Array(hKeys.length)
    for (const h of an.handlers) {
      const j = hIndex.get(h.key)
      const arrive = h.R
      const avail = depth[j] + arrive
      const cap = h.g === Infinity ? Infinity : arrive * h.g
      const served = Math.min(avail, cap)
      depth[j] = avail - served < 1e-9 ? 0 : avail - served
      ratio[j] = arrive > 0 ? served / arrive : 1
      hDepth[j][t] = depth[j]
      hLimit[j][t] = h.limit
      hBlocked[j][t] = h.blocked
    }
    // busy per part: the requests' share, plus the queue work's share at the rate it was really served (a part draining a backlog is at its limit)
    for (let i = 0; i < n; i++) busy[i][t] = an.us[i]
    const asyncOf = new Map()
    for (const h of an.handlers) {
      const j = hIndex.get(h.key)
      for (const a of h.at) {
        const o = asyncOf.get(a.i) || { w: 0, wr: 0 }
        o.w += a.load
        o.wr += a.load * ratio[j]
        asyncOf.set(a.i, o)
      }
    }
    for (const [i, o] of asyncOf) if (o.w > 0) busy[i][t] = an.us[i] + an.ua[i] * (o.wr / o.w)
    for (let j = 0; j < hKeys.length; j++) {
      for (const i of handlerParts[j]) {
        if (!queue.has(i)) queue.set(i, new Array(T).fill(0))
        queue.get(i)[t] += depth[j] / handlerParts[j].length
      }
    }
  }
  return { mults, busy, queue, fnNames, err, lat, hKeys, hDepth, hLimit, hBlocked, analyses, scenario }
}

module.exports = { simulate, scenariosOf, trafficAt, UNTOUCHED }
