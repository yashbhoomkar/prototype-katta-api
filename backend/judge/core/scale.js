'use strict'
// Why this file exists: JUDGE.md 5.5 gives the simulator (API-DESIGN 3.3.3) traffic per contract function instead of one stream, routes every function
// through the reader's canvas in one pass, lets each function's profile (profiles.js) put its load on the parts it touches, and judges the result with
// the simulator's own capacity, busy, autoscale, status and latency rules (simModel.js). This is that stage's model: built once per submission from the
// canvas, the profiles and the caps, then asked for as many passes as the tests need. Pure data in and out, no Python and no Node-only APIs.
//
// How it is organised, and why (JUDGE.md 5.5 "compute profiles once, not per pass"):
//   1. per submission: the profiles are compiled into classes (a contract function, a handler, a scheduled function), each with its expected events per run
//   2. per canvas variant (the design as drawn, or with a part removed): every class is walked through the canvas ONCE into "visits" (which part is visited how
//      often per run). Routing, proxies and shares are all settled there.
//   3. per pass: a visit list times a rate is the load; capacity, busy and latency are the shared model. A pass is a dot product, so a stress test's 24 passes
//      and a failure test's one pass per part cost no routing at all, and a removed unit (which changes no route) reuses the variant's visits.
const C = require('./constants')
const { compile } = require('./profiles')
const { topicMode } = require('./parts')
const { capacityOf, utilisationOf, queueingFactor, OVERLOADED_AT, HOT_AT, singlePointOfFailure, EPSILON } = require('./simModel')

// the settings a problem's caps clamp (JUDGE.md 8.3.1), each by the key a block declares for it
const CAPPED = ['instances', 'maxInstances', 'replicas', 'shards', 'nodes', 'partitions']
// the key that outside services are routed to: externals are not tied to a drawn part by name (JUDGE.md 8.5), so any sink on the way counts
const SINK = '@sink'
// the roles a failure test never removes: clients and schedulers start traffic, outside services belong to the problem (JUDGE.md 5.5); proxies and
// edge caches have no unit setting, so each_part has nothing to remove from them
const NEVER_REMOVED = new Set(['source', 'sink'])
// what one lost unit is called, for the message
const UNIT_WORD = { instances: 'instance', replicas: 'replica', nodes: 'node', partitions: 'partition', shards: 'shard' }

const isWriteKind = (t) => t === 'write' || t === 'cset' || t === 'publish' || t === 'external'

// the name a reader gave a part, else its id: the same rule the compile errors use
const nameOfNode = (node) => node.label || node.id

// The order of a class's stems: a walk from the entry along the calls, callee after caller (a back arrow of a call loop is cut); whatever the cut left out follows.
const stemOrder = (K) => {
  const order = []
  const seen = new Set()
  const calls = new Map()
  for (const e of K.events) {
    if (e.t !== 'call') continue
    if (!calls.has(e.stem)) calls.set(e.stem, [])
    calls.get(e.stem).push(e.target)
  }
  const visit = (s, path) => {
    if (seen.has(s)) return
    seen.add(s)
    path.add(s)
    for (const t of calls.get(s) || []) if (!path.has(t)) visit(t, path)
    path.delete(s)
    order.push(s)
  }
  if (K.entryStem !== null) visit(K.entryStem, new Set())
  order.reverse()
  for (const s of K.inv.keys()) if (!seen.has(s)) order.push(s)
  return order
}

// The visits as arrays in part order, so the same design always adds up in the same order.
const packVisits = (acc, noPath) => {
  const nodes = [...acc.keys()].sort((a, b) => a - b)
  const V = { node: Int32Array.from(nodes), r: new Float64Array(nodes.length), w: new Float64Array(nodes.length), sr: new Float64Array(nodes.length), sw: new Float64Array(nodes.length), noPath }
  nodes.forEach((node, j) => {
    const a = acc.get(node)
    V.r[j] = a.r
    V.w[j] = a.w
    V.sr[j] = a.sr
    V.sw[j] = a.sw
  })
  return V
}

// Builds the scale model of one design.
//   canvas, layout: the canvas document and parts.buildLayout of it; lookup: the components lookup (role, block, model, defaults, propsByKey)
//   judge: the judge file (functions, traffic, caps); raws: Map class key -> the profile chosen for it (profiles.chooseProfiles)
//   hitOf: (function name, cache) -> the hit ratio the cache earns it (profiles.hitRatios); declared: what the files declared (World.declared)
const buildScale = ({ canvas, layout, lookup, judge, raws, hitOf, declared }) => {
  const ids = canvas.nodes.map((nd) => nd.id)
  const n = ids.length
  const idx = new Map(ids.map((id, i) => [id, i]))
  const lay = ids.map((id) => layout.nodes.get(id))
  const spec = canvas.nodes.map((nd) => {
    const s = lookup.get(nd.component)
    // the scale stage needs what the simulator needs (capacity model, defaults), so a lookup of role and block alone cannot judge a design
    if (!s || !s.model || !s.defaults) throw new Error(`the scale stage needs the full components lookup (model and defaults); ${nd.component} has none`)
    return s
  })
  const role = spec.map((s) => s.role)
  const caps = judge.caps || {}
  const managedCaps = caps.managed || {}
  const hints = []

  // ---- settings: the part's settings with the defaults filled in, clamped to the problem's caps (JUDGE.md 8.3.1) ----
  // Why clamped here, once: a reader must not pass by setting a thousand replicas, and the clamp is the same in every pass
  const props = canvas.nodes.map((nd, i) => {
    const p = { ...spec[i].defaults, ...nd.props }
    for (const key of CAPPED) {
      // Why maxInstances only counts with autoscale on: it is the ceiling an autoscaled server grows to and means nothing to one that does not, so clamping it
      // there would only add a hint about a setting that changes nothing
      if (key === 'maxInstances' && !p.autoscale) continue
      if (!spec[i].propsByKey.has(key) || caps[key] === undefined || !(p[key] > caps[key])) continue
      hints.push({ code: 'clamped', part: nd.id, setting: key, from: p[key], to: caps[key], message: `${nameOfNode(lay[i])}: ${key} is ${p[key]}, but this problem allows at most ${caps[key]}, so it is judged with ${caps[key]}` })
      p[key] = caps[key]
    }
    return p
  })
  // a block's ceiling in requests a second from caps.managed (a part with no capacity gets it as its capacity), or null when the problem leaves it out
  const managed = spec.map((s) => (Object.hasOwn(managedCaps, s.block) ? managedCaps[s.block] : null))

  // ---- the canvas: arrows, and which parts run which file ----
  const out = ids.map(() => [])
  for (const e of canvas.edges || []) {
    const a = idx.get(e.from)
    const b = idx.get(e.to)
    if (a !== undefined && b !== undefined) out[a].push(b)
  }
  const stemOf = lay.map((l) => l.stem)
  // stem -> the set of parts running that file (a Set, so a hop is one lookup), and the outside services under the sink key
  const nodesOfStem = new Map()
  for (let i = 0; i < n; i++) {
    if (stemOf[i] === null) continue
    if (!nodesOfStem.has(stemOf[i])) nodesOfStem.set(stemOf[i], new Set())
    nodesOfStem.get(stemOf[i]).add(i)
  }
  nodesOfStem.set(SINK, new Set(ids.map((_, i) => i).filter((i) => role[i] === 'sink')))

  // the stream partitions that limit a consumer (the simulator's rule): the partitions of every event stream with an arrow into a part counted in instances
  const partitions = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    if (spec[i].block !== 'event-stream') continue
    for (const j of out[i]) if (role[j] === 'compute' && spec[j].model.units === 'instances') partitions[j] += props[i].partitions
  }

  // ---- 1. the classes: what each profile does per run, and how often it runs ----
  const functions = judge.functions || []
  const handlerList = (declared && declared.handlers) || []
  const scheduleList = (declared && declared.schedules) || []
  const peak = judge.traffic ? judge.traffic.peakRps : 0
  const classes = []
  const byKey = new Map()
  const addClass = (K) => {
    const raw = raws.get(K.key)
    K.raw = raw || null
    // Why a handler or schedule with no profile is not a class: it never ran in the tests, so it is charged nothing (JUDGE.md 5.4)
    if (!raw && K.kind !== 'call') return
    if (raw) {
      const c = compile(raw, (cache) => hitOf(K.kind === 'call' ? K.name : '', cache))
      K.inv = c.inv
      K.events = c.events
      K.entryStem = raw.part
    } else {
      K.inv = new Map()
      K.events = []
      K.entryStem = null
    }
    K.isWrite = K.events.some((e) => isWriteKind(e.t))
    K.byStem = new Map()
    K.pubs = new Map()
    K.ext = 0
    for (const e of K.events) {
      if (!K.byStem.has(e.stem)) K.byStem.set(e.stem, [])
      K.byStem.get(e.stem).push(e)
      if (e.t === 'publish') K.pubs.set(e.target, (K.pubs.get(e.target) || 0) + e.w)
      if (e.t === 'external') K.ext += e.w
    }
    K.a = 0
    K.b = 0
    K.index = classes.length
    classes.push(K)
    byKey.set(K.key, K)
  }
  for (const f of functions) {
    addClass({ key: f.name, kind: 'call', name: f.name, fn: f })
    // traffic comes from the problem, never from the client part's settings (JUDGE.md 5.5)
    const K = byKey.get(f.name)
    K.b = peak * f.share
  }
  // handlers: one class per (service, function), whatever the topics it listens to; a queue gives each message to one of its consumers (JUDGE.md 3.3)
  const consumersOf = new Map() // topic -> the distinct (service.fn) that handle it
  for (const h of handlerList) {
    if (!consumersOf.has(h.topic)) consumersOf.set(h.topic, new Set())
    consumersOf.get(h.topic).add(`${h.service}.${h.fn}`)
  }
  const topicBlock = (topic) => {
    const nodes = layout.byStem.get(topic)
    return nodes && nodes.length ? nodes[0].block : null
  }
  for (const h of handlerList) {
    const key = `handler:${h.service}.${h.fn}`
    if (!byKey.has(key)) addClass({ key, kind: 'handler', name: h.fn, service: h.service, topics: [] })
    const K = byKey.get(key)
    if (K) K.topics.push({ topic: h.topic, share: topicMode(topicBlock(h.topic)) === 'queue' ? 1 / consumersOf.get(h.topic).size : 1 })
  }
  // schedules: a fixed rate, not scaled by traffic: heavy work moved into a scheduler is still charged (JUDGE.md 5.5)
  for (const s of scheduleList) {
    const key = `schedule:${s.service}.${s.fn}`
    if (!byKey.has(key)) addClass({ key, kind: 'schedule', name: s.fn, service: s.service, parts: [] })
    const K = byKey.get(key)
    if (K) {
      K.a += 1 / s.every
      K.parts.push({ part: s.part, rate: 1 / s.every })
    }
  }
  // rates through the topics: a message published by a class is handled by every consumer (a queue: by one of them), at the rate it was published.
  // Linear in the traffic multiplier (rate = a + m b: schedules are the fixed part), so it is solved once here and a pass only multiplies.
  // Iterated a bounded number of rounds, so a chain of topics settles and a handler that publishes to itself stays finite instead of growing without end
  const handlers = classes.filter((K) => K.kind === 'handler')
  const topicRate = new Map() // topic -> { a, b } messages a second (at multiplier 1), kept for the weights of handler entries
  if (handlers.length) {
    for (let round = 0; round < 12; round++) {
      const sent = new Map()
      for (const K of classes) {
        for (const [topic, w] of K.pubs) {
          const s = sent.get(topic) || { a: 0, b: 0 }
          s.a += K.a * w
          s.b += K.b * w
          sent.set(topic, s)
        }
      }
      for (const [topic, s] of sent) topicRate.set(topic, s)
      for (const K of handlers) {
        let a = 0
        let b = 0
        for (const t of K.topics) {
          const s = sent.get(t.topic)
          if (s) {
            a += s.a * t.share
            b += s.b * t.share
          }
        }
        // a cap keeps a runaway loop from becoming Infinity, which would turn every number into NaN
        K.a = Math.min(a, 1e12)
        K.b = Math.min(b, 1e12)
      }
    }
  }
  // ---- 2. the routes ----
  // The entries of each class: where its requests start, as { from: part, front, weight, stream } with the weights adding to 1.
  // front: the request passes edge caches too (a client behind a CDN); stream: the request comes out of an event stream (its partitions limit the consumer)
  const entriesOf = (K) => {
    if (K.kind === 'call') {
      const clients = layout.clients.filter((c) => c.app === K.fn.client).map((c) => idx.get(c.id))
      return clients.map((from) => ({ from, front: true, weight: 1 / clients.length, stream: false }))
    }
    if (K.kind === 'schedule') {
      const total = K.parts.reduce((a, p) => a + p.rate, 0)
      const list = []
      for (const p of K.parts) for (const node of layout.byStem.get(p.part) || []) list.push({ from: idx.get(node.id), front: false, weight: p.rate / total, stream: false })
      return list
    }
    // a handler is reached from its topic's part, weighted by the share of the messages each topic brings
    const weights = K.topics.map((t) => {
      const s = topicRate.get(t.topic)
      return s ? (s.a + s.b) * t.share : 0
    })
    const sum = weights.reduce((a, b) => a + b, 0)
    const list = []
    K.topics.forEach((t, j) => {
      const nodes = layout.byStem.get(t.topic) || []
      const w = sum > 0 ? weights[j] / sum : 1 / K.topics.length
      for (const node of nodes) list.push({ from: idx.get(node.id), front: false, weight: w / nodes.length, stream: topicBlock(t.topic) === 'event-stream' })
    })
    return list
  }
  for (const K of classes) K.entries = entriesOf(K)

  // The router of one variant of the canvas (alive[i] = the part is there). route(from, stem, front) says how a request from one part reaches the parts
  // that run `stem`: through proxies only (a client's request may also pass edge caches), splitting evenly at each branch among the hops that lead there
  // ("a gateway or load balancer sends a function only to the parts behind it that serve it", JUDGE.md 5.5). Returns { t: part -> share, x: proxy -> share
  // of the requests passing through it } or null when no way is left. Memoised per variant: the same (part, stem) is asked once per class that needs it.
  // cut(u, h) says an arrow is down (a chaos `split`, JUDGE.md 8.10): the router then ignores it as if it were not drawn; null for none
  const makeRouter = (alive, cut) => {
    const memo = new Map()
    const walk = (u, stem, front, onPath) => {
      const key = `${u}|${stem}|${front ? 1 : 0}`
      if (memo.has(key)) return memo.get(key)
      const set = nodesOfStem.get(stem)
      onPath.add(u)
      const eligible = []
      for (const h of out[u]) {
        if (!alive[h] || (cut && cut(u, h))) continue
        if (set && set.has(h)) eligible.push({ t: new Map([[h, 1]]), x: null, via: -1 })
        else if ((role[h] === 'proxy' || (front && role[h] === 'edge-cache')) && !onPath.has(h)) {
          const d = walk(h, stem, front, onPath)
          if (d) eligible.push({ t: d.t, x: d.x, via: h })
        }
      }
      onPath.delete(u)
      let res = null
      if (eligible.length) {
        const f = 1 / eligible.length
        const t = new Map()
        const x = new Map()
        for (const e of eligible) {
          for (const [k, v] of e.t) t.set(k, (t.get(k) || 0) + v * f)
          if (e.x) for (const [k, v] of e.x) x.set(k, (x.get(k) || 0) + v * f)
          if (e.via >= 0) x.set(e.via, (x.get(e.via) || 0) + f)
        }
        res = { t, x }
      }
      memo.set(key, res)
      return res
    }
    return (from, stem, front) => walk(from, stem, front, new Set())
  }

  // The visits of one class on one variant: for each part, how many reads and writes of it one run of the class makes (and how many of the requests
  // came out of an event stream), with the proxies on the way counted as visits too. Also what could not be reached ({ stem, from } lists).
  // The stems are walked caller before callee, so a callee's share of the calls is known when it is reached (back arrows of a call loop are cut).
  const visitsOf = (K, route, alive) => {
    const acc = new Map()
    const noPath = []
    const failed = new Set()
    const add = (node, r, w, sr = 0, sw = 0) => {
      let a = acc.get(node)
      if (!a) acc.set(node, (a = { r: 0, w: 0, sr: 0, sw: 0 }))
      a.r += r
      a.w += w
      a.sr += sr
      a.sw += sw
    }
    // the compute parts and the proxies on the way count as writes when the class writes anywhere, else as reads (their capacities are equal either way)
    const hit = (node, v, sf = 0) => (K.isWrite ? add(node, 0, v, 0, v * sf) : add(node, v, 0, v * sf, 0))
    const pend = new Map()
    const addPend = (stem, node, v) => {
      let m = pend.get(stem)
      if (!m) pend.set(stem, (m = new Map()))
      m.set(node, (m.get(node) || 0) + v)
    }
    const stem0 = K.entryStem
    let streamShare = 0
    if (stem0 !== null) {
      for (const en of K.entries) {
        const d = route(en.from, stem0, en.front)
        if (!d) {
          noPath.push({ stem: stem0, from: en.from, entry: true })
          failed.add(stem0)
          continue
        }
        if (en.stream) streamShare += en.weight
        for (const [t, f] of d.t) addPend(stem0, t, en.weight * f)
        for (const [p, f] of d.x) hit(p, en.weight * f)
      }
    }
    const order = stemOrder(K)
    for (const A of order) {
      const invA = K.inv.get(A) || 0
      let here = pend.get(A)
      let total = 0
      if (here) for (const v of here.values()) total += v
      // Why the shortfall is spread evenly: a call that came back round a loop (cut above) still ran on some copy of the part, and its load must not vanish;
      // a part that could not be reached is left short on purpose, because that is what no path means
      if (total < invA - EPSILON && !failed.has(A)) {
        const live = [...(nodesOfStem.get(A) || [])].filter((i) => alive[i])
        if (live.length) {
          here = here || new Map()
          for (const i of live) here.set(i, (here.get(i) || 0) + (invA - total) / live.length)
        }
      }
      if (!here) continue
      for (const [node, v] of here) {
        hit(node, v, A === stem0 ? streamShare : 0)
        const share = invA > 0 ? v / invA : 0
        for (const e of K.byStem.get(A) || []) {
          const c = e.w * share
          if (!(c > 0)) continue
          if (e.t === 'external') {
            const d = route(node, SINK, false)
            if (!d) {
              noPath.push({ stem: SINK, from: node })
              continue
            }
            for (const [t, f] of d.t) add(t, 0, c * f)
            for (const [p, f] of d.x) hit(p, c * f)
            continue
          }
          const d = route(node, e.target, false)
          if (!d) {
            noPath.push({ stem: e.target, from: node })
            if (e.t === 'call') failed.add(e.target)
            continue
          }
          for (const [t, f] of d.t) {
            if (e.t === 'call') addPend(e.target, t, c * f)
            else if (e.t === 'read' || e.t === 'cget') add(t, c * f, 0)
            else add(t, 0, c * f)
          }
          for (const [p, f] of d.x) hit(p, c * f)
        }
      }
    }
    return packVisits(acc, noPath)
  }

  // a variant of the design: which parts are there, the visits of every class on it, and settings that differ (a unit lost)
  // cut: an optional (from part, to part) => true for an arrow that is down (a chaos split); routes are settled once here, like a removed part
  const makeVariant = (removed, patch, cut) => {
    const alive = new Uint8Array(n).fill(1)
    for (const i of removed) alive[i] = 0
    const route = makeRouter(alive, cut || null)
    return { alive, removed, patch: patch || new Map(), visits: classes.map((K) => visitsOf(K, route, alive)) }
  }

  // ---- 3. a pass ----
  const inR = new Float64Array(n)
  const inW = new Float64Array(n)
  const sR = new Float64Array(n)
  const sW = new Float64Array(n)
  const aR = new Float64Array(n) // the part of the load that is asynchronous work: handlers behind topics (a backlog the test may allow)
  const aW = new Float64Array(n)
  const util = new Float64Array(n)
  const factor = new Array(n)
  // the queueing factor each part would have with the handlers' work left out, used for latency when a test allows a backlog: the work behind a queue lags
  // instead of slowing what a request waits for (JUDGE.md 5.5)
  const factorSync = new Array(n)
  const capOfNode = new Array(n)
  // the shared model's capacity for a part, except that a gateway's rate limit is judged as a capacity: a gateway that drops requests is not a design that holds the load
  const capOf = (i, p, r, w, s1, s2) => {
    if (spec[i].block === 'api-gateway') return p.rateLimit > 0 ? { read: p.rateLimit, write: p.rateLimit, instances: null, streamFactor: 1 } : { read: null, write: null, instances: null, streamFactor: 1 }
    return capacityOf(spec[i], p, partitions[i], r, w, s1, s2, managed[i])
  }

  // One pass at a traffic multiplier (1 = the peak): the loads, then the busy figure of every part, then (when asked) the latency of every function.
  // The arrays in the answer are the model's own and are overwritten by the next pass, so read what you need before asking again.
  // slow (a chaos event, JUDGE.md 8.10): a Float64Array of factors per part (1 = normal). Why it multiplies the busy figure too: a request that takes f times
  // as long holds its unit f times as long (Little's law, the same reason a function's capacity is concurrency / latency), so a part slowed 5 x is 5 x as busy.
  const pass = (variant, mult, { latency = false, allowBacklog = false, slow = null } = {}) => {
    for (const a of [inR, inW, sR, sW, aR, aW]) a.fill(0)
    for (const K of classes) {
      const rate = K.a + K.b * mult
      if (!(rate > 0)) continue
      const V = variant.visits[K.index]
      const async = K.kind === 'handler'
      for (let j = 0; j < V.node.length; j++) {
        const i = V.node[j]
        inR[i] += rate * V.r[j]
        inW[i] += rate * V.w[j]
        sR[i] += rate * V.sr[j]
        sW[i] += rate * V.sw[j]
        if (async) {
          aR[i] += rate * V.r[j]
          aW[i] += rate * V.w[j]
        }
      }
    }
    let busiest = -1
    for (let i = 0; i < n; i++) {
      const p = variant.patch.get(i) || props[i]
      const cap = capOf(i, p, inR[i], inW[i], sR[i], sW[i])
      capOfNode[i] = cap
      const u = utilisationOf(cap, inR[i], inW[i], sR[i], sW[i]) * (slow ? slow[i] : 1)
      util[i] = u
      factor[i] = queueingFactor(u)
      if (allowBacklog && aR[i] + aW[i] > 0) {
        const sync = capOf(i, p, inR[i] - aR[i], inW[i] - aW[i], sR[i], sW[i])
        factorSync[i] = queueingFactor(utilisationOf(sync, inR[i] - aR[i], inW[i] - aW[i], sR[i], sW[i]) * (slow ? slow[i] : 1))
      } else factorSync[i] = factor[i]
      if (variant.alive[i] && (busiest < 0 || u > util[busiest])) busiest = i
    }
    const view = { util, factor, latFactor: allowBacklog ? factorSync : factor, cap: capOfNode, inR, inW, sR, sW, aR, aW, busiest, variant, mult, slow, latencyMs: null }
    if (latency) view.latencyMs = latencies(variant, view)
    return view
  }

  // the part's own time for a read or a write, stretched by how busy it is (null when overloaded: its requests time out)
  const timeAt = (i, view, write) => {
    const f = view.latFactor[i]
    if (f === null) return null
    const lat = spec[i].model.latencyMs
    return (write ? lat.write : lat.read) * f * (view.slow ? view.slow[i] : 1)
  }
  // Latency per contract function: the sum along its live chain (JUDGE.md 5.5). Every visit of one run costs the part's own time, so the proxies on the way, each
  // server it runs on, every read, write and cache access add up; a call to an outside service costs the problem's fixed time; a publish adds nothing and a
  // handler adds nothing (nobody waits for them). Null when any part on the chain is overloaded, or the chain has no path.
  const latencies = (variant, view) => {
    const res = new Map()
    for (const K of classes) {
      if (K.kind !== 'call') continue
      const V = variant.visits[K.index]
      let ms = K.ext * C.EXTERNAL_CALL_MS
      for (let j = 0; j < V.node.length && ms !== null; j++) {
        const i = V.node[j]
        if (role[i] === 'sink') continue
        if (V.r[j] > 0) {
          const t = timeAt(i, view, false)
          ms = t === null ? null : ms + V.r[j] * t
        }
        if (ms !== null && V.w[j] > 0) {
          const t = timeAt(i, view, true)
          ms = t === null ? null : ms + V.w[j] * t
        }
      }
      res.set(K.name, V.noPath.length ? null : ms)
    }
    return res
  }

  // ---- what a test asks of a pass ----
  // The parts a test counts as overloaded. With allowBacklog a part is let off only when its handlers' work is what puts it over (a queue's backlog is
  // the one thing such a test accepts); the synchronous load alone must still fit. The part is judged again without the handlers' load to tell.
  const overloaded = (view, allowBacklog) => {
    const list = []
    const variant = view.variant
    for (let i = 0; i < n; i++) {
      if (!variant.alive[i] || !(view.util[i] >= OVERLOADED_AT)) continue
      if (allowBacklog && view.aR[i] + view.aW[i] > 0) {
        const p = variant.patch.get(i) || props[i]
        const rest = capOf(i, p, view.inR[i] - view.aR[i], view.inW[i] - view.aW[i], view.sR[i], view.sW[i])
        if (!(utilisationOf(rest, view.inR[i] - view.aR[i], view.inW[i] - view.aW[i], view.sR[i], view.sW[i]) >= OVERLOADED_AT)) continue
      }
      list.push(i)
    }
    return list
  }
  // The busy figure of a part from its synchronous load alone (the handlers' work left out), slow included: what the requests that wait for an answer see.
  // Why it exists: the chaos simulator (timeline.js) serves requests first and lets queue work use what is left, which is how a queue lags behind
  // instead of slowing the request path (the same rule `overloaded` applies for a test that allows a backlog).
  const syncUtil = (view, i) => {
    if (!(view.aR[i] + view.aW[i] > 0)) return view.util[i]
    const p = view.variant.patch.get(i) || props[i]
    const rest = capOf(i, p, view.inR[i] - view.aR[i], view.inW[i] - view.aW[i], view.sR[i], view.sW[i])
    return utilisationOf(rest, view.inR[i] - view.aR[i], view.inW[i] - view.aW[i], view.sR[i], view.sW[i]) * (view.slow ? view.slow[i] : 1)
  }
  // the busy figure as the side that is over: reads or writes (for "first to break: orders_db (writes)")
  const sideOf = (view, i) => {
    const cap = view.cap[i]
    if (spec[i].role !== 'store' && spec[i].role !== 'cache' && spec[i].role !== 'fanout') return null
    const rd = cap.read === null ? 0 : view.inR[i] / cap.read
    const wr = cap.write === null ? 0 : view.inW[i] / cap.write
    return wr > rd ? 'writes' : 'reads'
  }
  // Who to name for a part that is over its limit: the function that puts the most load on it. A handler's load is named after the function whose
  // publishes feed it (that is the request that causes it), a schedule after itself.
  const blame = (view, i) => {
    const variant = view.variant
    let best = null
    let bestLoad = -1
    for (const K of classes) {
      const rate = K.a + K.b * view.mult
      const V = variant.visits[K.index]
      for (let j = 0; j < V.node.length; j++) {
        if (V.node[j] !== i) continue
        const load = rate * (V.r[j] + V.w[j])
        if (load > bestLoad) {
          bestLoad = load
          best = K
        }
      }
    }
    if (!best) return null
    if (best.kind === 'handler') {
      let origin = null
      let most = 0
      for (const K of classes) {
        if (K.kind !== 'call') continue
        let w = 0
        for (const t of best.topics) w += (K.pubs.get(t.topic) || 0) * K.b
        if (w > most) {
          most = w
          origin = K
        }
      }
      return origin ? origin.name : best.name
    }
    return best.name
  }

  // the parts that carry any load at all in a variant: the request paths a failure test removes from (JUDGE.md 5.5)
  const onPath = (variant) => {
    const set = new Set()
    for (const K of classes) {
      if (!(K.a + K.b > 0)) continue
      const V = variant.visits[K.index]
      for (let j = 0; j < V.node.length; j++) if (V.r[j] + V.w[j] > 0) set.add(V.node[j])
    }
    return [...set].sort((a, b) => a - b)
  }

  // What losing one unit of a part means, or null when the part is never removed (JUDGE.md 5.5): a database with a replica loses a replica (a primary lost is
  // replaced by one), one without any is removed entirely; a part counted in units loses one, or is removed entirely when it has one; a managed part has no
  // unit setting and stays. `have` is the units the part really ran with in the base pass (autoscale included).
  const lossOf = (i, view) => {
    if (NEVER_REMOVED.has(role[i]) || role[i] === 'proxy' || role[i] === 'edge-cache') return null
    const mod = spec[i].model
    const p = props[i]
    if (mod.readReplicas) {
      if (p[mod.readReplicas] >= 1) return { word: UNIT_WORD.replicas, patch: { ...p, [mod.readReplicas]: p[mod.readReplicas] - 1 } }
      return { whole: true }
    }
    if (mod.units) {
      const have = view.cap[i].instances === null ? p[mod.units] : view.cap[i].instances
      if (have < 2) return { whole: true }
      const patch = { ...p, [mod.units]: Math.max(1, p[mod.units] - 1) }
      // an autoscaled server that loses one also has one less to grow to
      if (p.autoscale && p.maxInstances !== undefined) patch.maxInstances = Math.max(1, p.maxInstances - 1)
      return { word: UNIT_WORD[mod.units] || 'unit', patch }
    }
    return null
  }

  // the parts of each zone, for each_zone: every part whose chain of groups includes it, except what is never removed (JUDGE.md 5.5).
  // A canvas that draws no zone has one failure domain: all of it (so a design with nothing in two places cannot pass a zone test by not drawing zones).
  const zones = () => {
    const groups = new Map((canvas.groups || []).map((g) => [g.id, g]))
    const inside = (nd, zoneId) => {
      for (let g = nd.parent, depth = 0; g !== undefined && depth < 8; g = groups.get(g) && groups.get(g).parent, depth++) if (g === zoneId) return true
      return false
    }
    const list = (canvas.groups || []).filter((g) => g.kind === 'zone')
    const removable = (i) => !NEVER_REMOVED.has(role[i])
    const all = ids.map((_, i) => i)
    if (!list.length) return [{ id: null, name: 'the whole design (it has no zone drawn)', parts: all.filter(removable) }]
    const drawn = list.map((g) => ({ id: g.id, name: g.label ? `zone "${g.label}"` : `zone ${g.id}`, parts: all.filter((i) => removable(i) && inside(canvas.nodes[i], g.id)) }))
    // Zones that hold no part (empty, stacked or drawn beside the parts) protect nothing, because a part is in a zone only by its parent group: when every zone is
    // empty the design is as good as one with no zone drawn, so it is one failure domain too (JUDGE.md 5.5). Without this a lost empty zone removes nothing and the test passes
    if (drawn.every((z) => !z.parts.length)) return [{ id: null, name: 'the whole design (no zone holds a part)', parts: all.filter(removable), noZoneHolds: true }]
    return drawn
  }

  // The zone of every part (its innermost zone group's id, or null for a part outside every zone) and the zones' names: what a chaos `split` cuts between
  const zoneGroups = new Map((canvas.groups || []).map((g) => [g.id, g]))
  const zoneIdOf = canvas.nodes.map((nd) => {
    for (let g = nd.parent, depth = 0; g !== undefined && depth < 8; g = zoneGroups.get(g) && zoneGroups.get(g).parent, depth++) if (zoneGroups.get(g) && zoneGroups.get(g).kind === 'zone') return g
    return null
  })
  const zoneName = (id) => { const g = zoneGroups.get(id); return g && g.label ? `zone "${g.label}"` : `zone ${id}` }
  // the part indexes that hold a topic (a queue or a stream file): where its backlog is
  const topicParts = (topic) => (layout.byStem.get(topic) || []).map((nd) => idx.get(nd.id))

  // ---- the hints the simulator would give about this design at the peak, from one pass (JUDGE.md 5.6 "the simulator's own warnings") ----
  const simulatorHints = (view) => {
    const found = []
    const variant = view.variant
    const reached = new Set(onPath(variant))
    for (let i = 0; i < n; i++) {
      if (!reached.has(i)) continue
      const name = nameOfNode(lay[i])
      const p = variant.patch.get(i) || props[i]
      const spof = singlePointOfFailure(spec[i], p, view.cap[i].instances, name)
      if (spof) found.push({ code: 'SINGLE_POINT_OF_FAILURE', part: ids[i], message: spof })
      const u = view.util[i]
      if (u >= HOT_AT && u < OVERLOADED_AT) found.push({ code: 'HOT', part: ids[i], message: `${name} is ${Math.round(u * 100)}% busy at the peak. It still answers, but every extra request makes it slower: add capacity before it saturates.` })
    }
    return found
  }

  // the design as drawn, with every part there: the variant most passes use
  const base = makeVariant([])

  return { ids, n, base, classes, spec, role, props, hints, lay, nameOf: (i) => nameOfNode(lay[i]), idx, makeVariant, pass, overloaded, syncUtil, zoneIdOf, zoneName, topicParts, sideOf, blame, onPath, lossOf, zones, simulatorHints }
}

module.exports = { buildScale, SINK }
