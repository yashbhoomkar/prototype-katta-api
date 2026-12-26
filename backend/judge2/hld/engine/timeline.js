'use strict'
// Why this file exists: the timeline half of the HLD engine (22 section 5, "Timeline (chaos)"). The steady engine answers "is the
// design fine at this load?"; this one answers "what happens, second by second, when something breaks?" (H-G12 to H-G16):
// 100 ms steps over 60 simulated seconds, a fault starting at a set time, health checks that notice it late, traffic that moves
// to the units left, retries that add load, queues that grow and drain, a database that fails over, a cache that refills.
//
// What it reuses and what it adds. The per-part capacity maths (units, per-unit rates, shared budgets, function caps) is read
// from `analyseLoad` once at the start, never re-derived. The p99 chain along an endpoint's path is `slowestRouteMs` of the steady
// engine. The per-step work is only what time changes: how many units are alive and in rotation, how slow a part is, how warm a
// cache is, what is queued. It knows no test, no verdict and no fault by name: a fault is an object in a registry passed in
// (`options.faults`), and it reaches the engine only through the small API below (loseUnits, slowdown, emptyCache, cutLink).
// No clock, no randomness, no fs: time is the step counter, so the same input gives a deep-equal report in the browser and on the server.
//
// THE MODEL (each choice is Claude's estimate, owner to confirm; every number is an option and a default below):
//  * Fluid, not per request: a step moves `rate x dt` requests through each part; nothing is random.
//  * A unit that dies keeps getting its share of traffic until the health check removes it: detection = interval x unhealthy
//    threshold (5 s x 2 = 10 s, the Google Cloud health-check defaults). Requests sent to a dead unit fail at once. After detection
//    the part's share of traffic moves: to its other units, and, if it has sibling parts (api_a beside api_b), to them by units.
//  * Retries: a failed attempt of an endpoint that is safe to retry is tried again 1 s later, up to 2 retries (3 attempts). Each
//    retry is real extra load on every part of the path. An endpoint that is not safe to retry (a create) is never retried.
//    Errors are counted per attempt, like a balancer's 5xx graph, so retries add load but never hide a failure.
//  * A part's capacity is what its alive units can do (slowed by a slowdown). Demand above it waits in a queue; a request that
//    would wait over 2 s gives up and is dropped (a client's call timeout). The wait adds to latency (p99 = longest of the M/M/c
//    wait at the busy share and the queue's own wait).
//  * SQL / document stores have a primary: writes need it. If it dies, writes fail until a replica is promoted: detection (10 s)
//    plus 20 s of promotion = 30 s after the failure, if a replica is alive; reads are served by the other units meanwhile.
//  * A SQL or document node is one machine for reads, writes and searches (ops.js sharedNodeBudget): when they need more than a
//    step holds, each gets its part in proportion, and every limit shows the node's summed busy share.
//  * A database split into shards is that many small databases: each takes an equal share of the calls, has its own queue and
//    its own primary. Lost units are spread over the shards, and each shard that loses its primary fails over by itself.
//  * A cache holds a share `warmth` of its hot set. A flush sets it to 0, a lost node takes its share of keys. A lookup that
//    cannot be answered (flushed, node dead, cut off, over capacity) is a MISS that goes to the store, never an error. A miss on a
//    hot key stores it, so warmth refills at the rate hot lookups arrive over the hot set's size: time constant = hot keys / hot
//    lookups per second (the URL shortener: 1 M keys / 3,564 a second = 281 s, so a flush at the peak is mostly NOT refilled in 60 s).
//    Where a hot set is named, warmth refills only up to what the memory still alive can hold (costs warmthCaps).
//  * Later work (cost rows with `later`): the request ends when the message is accepted. What the readers (worker or function)
//    cannot do now waits, one backlog per endpoint shared by its readers, never dropped by the 2 s rule. Only accepted requests
//    enter it. Parts they pass work to (and a shared account limit) serve requests first; what is left limits how fast the readers go (a slow or dead store holds them back). Work passed on
//    follows what the readers DO in a step. A dead reader loses nothing (redelivery). A cache never holds a reader back.
//  * A server copy holds a fixed number of requests at once (capacity.yaml). Each is held while it waits for what it calls, so
//    a slow part can fill them and turn away requests that never use it (engine/held.js), with the held time of the step
//    before. A request that fails at once on a dead unit is not held.
//  * A refused request (rate limit, full places, dead unit, cut) never reaches what is behind: each part is asked only for
//    the calls of requests that got through the stages before it, as of the step before (engine/thin.js).
//  * Not modelled (the notes of the report say so): a failed call does not stop the calls a server makes beside it (no order
//    among them is known); workers and functions are not filled by slow parts; clients behind a partitioned zone do not
//    re-route; a hot key (H-G10 is steady only). A caller gives up on a soft cache read after held.js SOFT_WAIT_MS, but
//    only the lookups the cache drops or cannot answer go to the store, not those that merely ran out of that time.
const { deepFreeze } = require('../load/freeze')
const { HIT_RATIO_RE, hiddenValue, hasLaterWork, r12 } = require('../load/problemSpec')
const { computePaths } = require('../route')
const { computeCosts, warmthCaps } = require('../costs')
const { analyseLoad, normalizeScenario, slowestRouteMs, slicesFor, HOP_MS, BUSY_CAP, DOWN_WAIT_MS, keptShare } = require('./steady')
const { opFor, sharesNode, EXTERNAL_MS } = require('./ops')
const { TAIL, p99WaitMs, meanWaitMs } = require('./queueing')
const { aliveByShard, shardCapacity } = require('./shards')
const { placesOf, heldPairs, callMs, heldMs, biggestWait } = require('./held')
const { thinPlan, throughShares, rowShare } = require('./thin')
const { shardsOf } = require('../load/capacity')

// Why one frozen table: every tunable of the model in one place, so the owner changes a number here (or passes it in `options`)
// and the report echoes what was used. Each value is an estimate, written with its reason.
const TIMELINE_DEFAULTS = Object.freeze({
  // Why 60 s at 100 ms: the plan's own figures (22 section 5)
  durationS: 60,
  stepMs: 100,
  // Why 5 s x 2: Google Cloud's health-check defaults (check every 5 s, unhealthy after 2 fails); AWS and Azure defaults (30 s x 3 to 5)
  // would never notice a failure inside a 60 s run, and a design is judged on a tuned setup, not on a lazy one
  health: Object.freeze({ intervalS: 5, unhealthyThreshold: 2 }),
  // Why 20 s after detection: managed SQL failover is quoted at 30 s to 2 minutes (Aurora about 30 s, RDS Multi-AZ 60 to 120 s);
  // the best documented case is used so a design is not failed for the provider's slowness, 10 s detection + 20 s = 30 s
  failover: Object.freeze({ promoteS: 20 }),
  // Why 2 retries, 1 s apart: the usual client default is 2 to 3 attempts; a fixed gap is used because jitter needs randomness
  retry: Object.freeze({ max: 2, delayS: 1 }),
  // Why 2 s: a client's call to a store or a cache gives up after about 1 to 5 s by default; a request that would wait longer is lost.
  // A cache read the caller can do without is given up sooner, in both engines (held.js SOFT_WAIT_MS)
  queueWaitS: 2,
})

// Why a tiny weight and not 0: a part with every unit out of rotation must get (almost) none of its siblings' traffic, but the
// route and cost steps divide by the total of the weights, which would be 0/0 if every sibling were out
const EPS_UNITS = 1e-12
// Why a very large number and not Infinity: it stands for "never full" for a store that grows, and it must still add, subtract
// and survive JSON
const GROWN = 1e12
// Why a separator that cannot be in an id: (part, op) keys must not collide
const SEP = '\u0000'

// Why these checks here: a Scenario is built by code, and a bad one gives a wrong verdict silently (the same reason as steady)
function positive(value, what) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new RangeError(`${what} must be a number above 0, got ${JSON.stringify(value)}`)
  return value
}
function notNegative(value, what) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new RangeError(`${what} must be a number from 0, got ${JSON.stringify(value)}`)
  return value
}

// Why merged one level deep: a caller may change one number (`health.intervalS`) and keep the other defaults
function resolveOptions(options) {
  const o = options ?? {}
  const pick = (key) => ({ ...TIMELINE_DEFAULTS[key], ...(o[key] ?? {}) })
  const cfg = {
    durationS: positive(o.durationS ?? TIMELINE_DEFAULTS.durationS, 'options.durationS'),
    stepMs: positive(o.stepMs ?? TIMELINE_DEFAULTS.stepMs, 'options.stepMs'),
    health: pick('health'),
    failover: pick('failover'),
    retry: pick('retry'),
    queueWaitS: positive(o.queueWaitS ?? TIMELINE_DEFAULTS.queueWaitS, 'options.queueWaitS'),
  }
  positive(cfg.health.intervalS, 'options.health.intervalS')
  positive(cfg.health.unhealthyThreshold, 'options.health.unhealthyThreshold')
  notNegative(cfg.failover.promoteS, 'options.failover.promoteS')
  notNegative(cfg.retry.max, 'options.retry.max')
  positive(cfg.retry.delayS, 'options.retry.delayS')
  return cfg
}

// Why the same spec with the cache hit ratio set to x: a row that follows `cache_hit_ratio` is linear in it, so two runs of the
// cost step (x = 0 and x = 1) give every row's count at ANY ratio without running it again each step. Only the cache's ratio
// moves: the CDN's ratio is a property of the drawing, not of a fault.
function specWithCacheRatio(spec, x) {
  const hidden = spec.hld.hidden.map((h) => {
    const m = HIT_RATIO_RE.exec(h.name)
    return m && m[1] === 'cache' ? { ...h, value: x } : h
  })
  return { ...spec, hld: { ...spec.hld, hidden } }
}

// Why the whole run in one function: the state (units, queues, warmth, retries) is shared by every step, and passing it around
// as arguments would only hide it. `input` is { spec, design, paths, costs, capacity } (as for runSteady); `scenario` is the steady
// Scenario (multiplier, removed) plus `burst: { at, forS, multiplier, endpoint? }` and `faults: [{ fault, at, params }]`; `options` is the
// model (TIMELINE_DEFAULTS) plus `faults`, the registry that turns a fault id into an object { id, apply }.
function runTimeline(input, scenario, options) {
  const cfg = resolveOptions(options)
  const { spec, design, paths, capacity } = input
  const sc = normalizeScenario(scenario, spec, design)
  if (sc.hotKey !== null) throw new RangeError('the timeline engine does not model a hot key (H-G10 is a steady test)')
  const burst = readBurst(scenario?.burst, spec.endpoints.map((e) => e.key))
  const dt = cfg.stepMs / 1000
  const N = Math.round((cfg.durationS * 1000) / cfg.stepMs)
  // Why a ceil with a hair taken off: 40 s / 0.1 s is 400.00000000000006 in floating point and must not fall on step 401
  const stepOf = (seconds) => Math.ceil((seconds * 1000) / cfg.stepMs - 1e-9)
  // Why in steps: the loop counts steps, and the delays of the model are seconds
  const detectSteps = stepOf(cfg.health.intervalS * cfg.health.unhealthyThreshold)
  const promoteSteps = stepOf(cfg.failover.promoteS)
  const cacheRatio = hiddenValue(spec, 'cache_hit_ratio')

  // ---------- parts and their groups (the capacity maths comes from analyseLoad, once) ----------
  // Why a copy of the drawing with `units` = the units in rotation: routes and costs share traffic between sibling parts by units
  // (22 section 4), so a part whose units a health check removed gets a smaller share with no new rule: the same two steps, run again.
  const flat = (routed) => ({
    ...design,
    parts: design.parts.map((p) => (p.route === 'source' || p.capKind === null ? p : { ...p, units: Math.max(routed.get(p.id), EPS_UNITS) })),
  })
  const fullRouted = new Map(design.parts.map((p) => [p.id, p.units]))
  const spec0 = cacheRatio === null ? spec : specWithCacheRatio(spec, 0)
  const spec1 = cacheRatio === null ? spec : specWithCacheRatio(spec, 1)
  const costsLo0 = computeCosts(spec0, design, paths)
  // Why the union of the ratio-0 and ratio-1 rows: a row that follows the hit ratio with no `complement` is 0 at ratio 0, so groups
  // built from the ratio-0 rows alone had no group for it and its load was dropped in every timeline. A row that is in both keeps
  // its ratio-0 count (the structure only needs which (part, op) exist; the loop below recomputes every count).
  const costsHi1 = cacheRatio === null ? costsLo0 : computeCosts(spec1, design, paths)
  const costsUnion = costsLo0.map((c) => {
    const have = new Set(c.rows.map((r) => r.part + SEP + r.op))
    const extra = (costsHi1.find((h) => h.endpoint === c.endpoint)?.rows ?? []).filter((r) => !have.has(r.part + SEP + r.op))
    return extra.length === 0 ? c : { ...c, rows: [...c.rows, ...extra] }
  })
  const structure = analyseLoad({ spec: spec0, design, paths, costs: costsUnion, capacity }, { multiplier: 1, lastsS: sc.lastsS })

  const P = new Map()
  const partList = []
  const G = []
  const groupOfRow = new Map()
  for (const { part, groups } of structure.parts) {
    const kindRow = capacity.kinds[part.capKind]
    const ps = {
      id: part.id, part, U: part.units, dead: 0, detected: 0, hasPrimary: kindRow.unitsFrom === 'shards_with_replicas' || kindRow.quorum !== undefined, primaryDown: false,
      // the members that must live, and the steps an election takes (both only for a quorum kind)
      majority: kindRow.quorum ? Math.floor(part.units / 2) + 1 : 0, electSteps: kindRow.quorum ? Math.max(1, Math.round(kindRow.quorum.failover_s / dt)) : 0,
      isCache: part.role === 'cache', warm: 1, warmCap: 1, slowActive: new Map(), slow: 1, cuts: new Map(), cutShare: 0,
      // reads and writes of such a part are done by the same machines (ops.js)
      shared: sharesNode(part.capKind),
      groups: [], lagDrop: 0, soft: 0, lookups: 0,
      alive: [], routed: [], warmth: [],
      // null for a part in one piece, so a database with 1 shard runs exactly as before shards counted
      shard: null, perShard: part.units,
    }
    // Why on the part: null for a kind with no places. `perRequestS` is how long one request was held in the step before,
    // `by` the places each awaited part takes, `filled` whether full places ever turned a request away
    ps.places = placesOf(capacity, part)
    if (ps.places) Object.assign(ps, { perRequestS: 0, used: 0, by: new Map(), filled: false, peak: 0, waitingFor: null, heldBusy: [] })
    const shards = shardsOf(capacity, part.capKind, part.sizes)
    if (shards > 1) {
      ps.perShard = part.units / shards
      ps.shard = Array.from({ length: shards }, () => ({ dead: 0, detected: 0, primaryDown: false }))
    }
    for (const g of groups.values()) {
      const gs = {
        index: G.length, ps, limit: g.limit, unit: g.unit, unitScoped: g.scope === 'unit', units: g.units, total: g.total, shareKey: g.shareKey, grows: g.grows,
        scope: g.scope, perUnit: g.perUnit, everyShard: g.everyShard, ceiling: g.ceiling,
        // one queue per shard; `q` stays their sum
        shardQ: ps.shard === null ? null : new Array(ps.shard.length).fill(0),
        q: 0, demand: [], capacity: [], busy: [], queue: [], dropped: [],
      }
      for (const o of g.ops) groupOfRow.set(part.id + SEP + o.op, { gi: gs.index, ms: opFor(part.capKind, o.op).ms, stage: `${part.capKind}:${o.op}` })
      ps.groups.push(gs)
      G.push(gs)
      if (ps.places?.requestLimit === g.limit) ps.requests = gs
    }
    P.set(part.id, ps)
    partList.push(ps)
  }
  for (const [id, n] of Object.entries(sc.removed)) {
    const ps = P.get(id)
    if (!ps) continue
    ps.dead = ps.detected = Math.min(n, ps.U)
    // the same spread as the steady engine, for units that were already gone when the run starts
    if (ps.shard) aliveByShard(ps.shard.length, ps.perShard, ps.dead).forEach((nodes, i) => (ps.shard[i].dead = ps.shard[i].detected = ps.perShard - nodes))
  }
  // Why on every death and not every step: the memory left only changes when units die
  const capCaches = () => {
    const caps = warmthCaps(spec, design, paths, (id) => P.get(id)?.dead ?? 0)
    for (const ps of partList) if (ps.isCache) ps.warmCap = caps.get(ps.id) ?? 1
  }
  // Why min and not a product: the lost keys are already out of warmth, so multiplying by the cap would count the loss twice
  const clipWarmth = () => {
    for (const ps of partList) if (ps.isCache) ps.warm = Math.min(ps.warm, ps.warmCap)
  }
  // Why at the start too: units removed by the scenario were never there to hold keys (the steady engine judges them the same way)
  capCaches()
  clipWarmth()

  // ---------- events: how a fault reaches the engine ----------
  // Why a map from step to actions: a fault is turned into dated actions before the run, and an action may date later ones (a death
  // dates its health check and its failover). The order within a step is the order they were dated, so equal input runs the same way.
  const byStep = new Map()
  const log = []
  const schedule = (step, fn) => {
    if (step >= N) return
    if (!byStep.has(step)) byStep.set(step, [])
    byStep.get(step).push(fn)
  }
  // Why a flag: the costs step only needs to run again when the units in rotation change (a health check fired), not every step
  let routingDirty = true
  // Why a log in the report: the reader's result screen tells the story ("a copy died at 5 s, was removed at 15 s")
  const note = (i, type, part, detail) => log.push({ atS: r12(i * dt), type, part, detail })
  // Why recomputed from the active set and not divided back: two overlapping slowdowns must end in the right order
  const recomputeSlow = (ps) => {
    let f = 1
    for (const v of ps.slowActive.values()) f *= v
    ps.slow = f
  }
  // Why the same idea for cuts: overlapping partitions combine as independent losses and each ends on its own
  const recomputeCut = (ps) => {
    let keep = 1
    for (const v of ps.cuts.values()) keep *= 1 - v
    ps.cutShare = 1 - keep
  }
  // Why a message that names the id: a typo in a scenario must say which part it could not find
  const needPart = (id) => {
    const ps = P.get(id)
    if (!ps) throw new RangeError(`fault names "${id}", which is not a part that does work in this drawing`)
    return ps
  }
  const time = (atS, what) => notNegative(atS, what)
  // Why a counter: a slowdown or a cut must be undone by exactly the action that made it, even when two are active at once
  let token = 0

  // Why only zones that hold a part: a zone nobody uses cannot be lost (22 section 6.1, H-G13: "zones holding no part are not counted")
  const zones = [...new Set(partList.map((ps) => ps.part.zone).filter((z) => z !== null))].sort()
  // Why one node at a time from the shard that has lost the fewest: the same spread as `aliveByShard`, while keeping which
  // shard lost its primary, since each shard is detected and fails over on its own
  const loseFromShards = (ps, i, count, which, standby) => {
    const hit = []
    const primaries = []
    for (let k = 0; k < count; k++) {
      let pick = null
      for (const s of ps.shard) {
        // "replica" never takes a primary that is still up
        const takeable = ps.perShard - s.dead - (which === 'replica' && !s.primaryDown ? 1 : 0)
        if (takeable > 0 && (pick === null || s.dead < pick.dead)) pick = s
      }
      if (pick === null) break
      if (which === 'primary' && !pick.primaryDown) {
        pick.primaryDown = true
        primaries.push(pick)
      }
      pick.dead += 1
      hit.push(pick)
    }
    if (hit.length === 0) return
    ps.dead += hit.length
    note(i, 'units_lost', ps.id, { units: hit.length, primary: primaries.length > 0 })
    const back = standby ? stepOf(standby.failoverS) : Infinity
    // Why only before the standby takes over: a health check that would fire later finds the unit already back
    if (detectSteps < back) {
      schedule(i + detectSteps, (j) => {
        for (const s of hit) s.detected += 1
        ps.detected += hit.length
        routingDirty = true
        note(j, 'units_removed', ps.id, { units: hit.length })
      })
    }
    if (standby) {
      schedule(i + back, (j) => {
        for (const s of hit) {
          s.dead -= 1
          if (detectSteps < back) s.detected -= 1
        }
        for (const s of primaries) s.primaryDown = false
        ps.dead -= hit.length
        if (detectSteps < back) ps.detected -= hit.length
        routingDirty = true
        note(j, 'failover', ps.id, { units: hit.length })
      })
    } else if (primaries.length > 0) {
      schedule(i + detectSteps + promoteSteps, (j) => {
        // a replica is promoted only in a shard that still has one
        const promoted = primaries.filter((s) => ps.perShard - s.dead >= 1)
        for (const s of promoted) s.primaryDown = false
        if (promoted.length > 0) note(j, 'failover', ps.id, {})
      })
    }
  }

  const engine = {
    durationS: cfg.durationS,
    stepMs: cfg.stepMs,
    zones: Object.freeze(zones),
    // what a fault may read of the drawing: plain facts, never the live state
    // Why `managedOne`: a regional part whose kind is one managed service per Region (units_from one: queue, topic, gateway, DNS...)
    // has no nodes of the reader's to lose, and the provider spreads it over every zone; a fault reads this flag to leave it alone
    parts: Object.freeze(partList.map((ps) => Object.freeze({ id: ps.id, kind: ps.part.kind, role: ps.part.role, zone: ps.part.zone, units: ps.U, hasPrimary: ps.hasPrimary, managedOne: ps.part.zone === null && ps.part.capKind !== null && capacity.kinds[ps.part.capKind].unitsFrom === 'one' }))),
    // Why here: every fault names its target the same way (a part id, or a role such as "cache"), so the lookup and its messages live once
    select(target) {
      const { part, role } = target ?? {}
      if (typeof part === 'string') return [needPart(part).id]
      if (typeof role === 'string') {
        const ids = partList.filter((ps) => ps.part.role === role).map((ps) => ps.id)
        if (ids.length === 0) throw new RangeError(`fault names role "${role}", which no part of this drawing has`)
        return ids
      }
      throw new RangeError('a fault needs `part` (an id) or `role` (such as "cache")')
    },
    // Why `primary`: for a store with a primary, which unit dies decides whether writes stop; the worst case is the default
    loseUnits(id, count, atS, opts) {
      const ps = needPart(id)
      if (!Number.isInteger(count) || count < 1) throw new RangeError(`units to lose must be a whole number from 1, got ${JSON.stringify(count)}`)
      const which = opts?.which ?? 'primary'
      if (which !== 'primary' && which !== 'replica') throw new RangeError(`which must be "primary" or "replica", got ${JSON.stringify(which)}`)
      // Why not in a zone loss unless it spans zones: a standby kept in the lost zone is gone with the primary
      const standby = ps.part.standby && (opts?.zoneLost !== true || ps.part.standby.spansZones) ? ps.part.standby : null
      schedule(stepOf(time(atS, 'fault time')), (i) => {
        if (ps.shard) return loseFromShards(ps, i, count, which, standby)
        const alive = ps.U - ps.dead
        if (alive <= 0) return
        // a primary is one unit; "replica" never takes it
        const primaryAlive = ps.hasPrimary && !ps.primaryDown
        let n = Math.min(count, which === 'replica' && primaryAlive ? alive - 1 : alive)
        if (n <= 0) return
        const takesPrimary = ps.hasPrimary && which === 'primary' && primaryAlive
        ps.dead += n
        if (ps.isCache) {
          ps.warm *= (alive - n) / alive
          capCaches()
        }
        note(i, 'units_lost', ps.id, { units: n, primary: takesPrimary })
        const back = standby ? stepOf(standby.failoverS) : Infinity
        // Why the units simply return: the standby is the provider's, so it adds no capacity, only brings back what was lost, data too
        if (standby) {
          schedule(i + back, (j) => {
            ps.dead -= n
            if (detectSteps < back) ps.detected -= n
            if (takesPrimary) ps.primaryDown = false
            routingDirty = true
            note(j, 'failover', ps.id, { units: n })
          })
        }
        // the health check removes them from rotation after its delay; not for units the standby already brought back
        if (detectSteps < back) schedule(i + detectSteps, (j) => {
          ps.detected += n
          routingDirty = true
          // Why here: now the other caches of the pool take the dead one's keys, and they cannot hold more than their memory
          if (ps.isCache) clipWarmth()
          note(j, 'units_removed', ps.id, { units: n })
        })
        if (takesPrimary && standby) ps.primaryDown = true
        else if (takesPrimary) {
          ps.primaryDown = true
          // Why its own time: a quorum's members watch their leader themselves and elect in about a second
          schedule(i + (ps.electSteps || detectSteps + promoteSteps), (j) => {
            // a replica is promoted only if one is alive
            if (ps.U - ps.dead >= 1) {
              ps.primaryDown = false
              note(j, 'failover', ps.id, {})
            }
          })
        }
      })
    },
    // Why a start and an end: "5 x slower for 60 s" must give the speed back; two slowdowns on one part multiply
    slowdown(id, factor, fromS, untilS) {
      const ps = needPart(id)
      positive(factor, 'slowdown factor')
      const key = token++
      schedule(stepOf(time(fromS, 'fault time')), (i) => {
        ps.slowActive.set(key, factor)
        recomputeSlow(ps)
        note(i, 'slow_start', ps.id, { factor })
      })
      if (Number.isFinite(untilS)) {
        schedule(stepOf(untilS), (i) => {
          ps.slowActive.delete(key)
          recomputeSlow(ps)
          note(i, 'slow_end', ps.id, {})
        })
      }
    },
    emptyCache(id, atS) {
      const ps = needPart(id)
      if (!ps.isCache) throw new RangeError(`"${id}" is not a cache, so it cannot be flushed`)
      schedule(stepOf(time(atS, 'fault time')), (i) => {
        ps.warm = 0
        note(i, 'cache_emptied', ps.id, {})
      })
    },
    // Why only arrows between two named zones: the drawing says where a zoned part sits, but not where the nodes of a regional
    // part (zone null) sit, so a regional part is reachable from every zone. A cut arrow loses the share of the callee's traffic
    // that comes from the caller, by units; there is no detection and no re-route (the minimal model, said in the notes).
    cutLink(zoneA, zoneB, fromS, untilS) {
      if (!zones.includes(zoneA) || !zones.includes(zoneB) || zoneA === zoneB) throw new RangeError(`a partition needs two different zones of the drawing (${zones.join(', ') || 'none'}), got ${JSON.stringify([zoneA, zoneB])}`)
      const callersOf = new Map()
      for (const a of design.arrows) {
        const from = P.get(a.from)
        if (from && P.has(a.to)) (callersOf.get(a.to) ?? callersOf.set(a.to, []).get(a.to)).push(from)
      }
      const cutShare = new Map()
      for (const [to, callers] of callersOf) {
        const total = callers.reduce((s, c) => s + c.U, 0)
        const toZone = P.get(to).part.zone
        let lost = 0
        for (const c of callers) {
          const cz = c.part.zone
          if (cz !== null && toZone !== null && cz !== toZone && [cz, toZone].every((z) => z === zoneA || z === zoneB)) lost += c.U
        }
        if (lost > 0 && total > 0) cutShare.set(to, lost / total)
      }
      const key = token++
      schedule(stepOf(time(fromS, 'fault time')), (i) => {
        for (const [id, f] of cutShare) {
          P.get(id).cuts.set(key, f)
          recomputeCut(P.get(id))
        }
        note(i, 'partition_start', null, { zones: [zoneA, zoneB], parts: [...cutShare.keys()] })
      })
      if (Number.isFinite(untilS)) {
        schedule(stepOf(untilS), (i) => {
          for (const id of cutShare.keys()) {
            P.get(id).cuts.delete(key)
            recomputeCut(P.get(id))
          }
          note(i, 'partition_end', null, {})
        })
      }
      return [...cutShare.keys()]
    },
  }

  const faultsIn = scenario?.faults ?? []
  if (!Array.isArray(faultsIn)) throw new RangeError('scenario.faults must be a list')
  const registry = options?.faults ?? {}
  const faultsOut = faultsIn.map((f, k) => {
    const impl = Object.hasOwn(registry, f?.fault) ? registry[f.fault] : null
    if (impl === null) throw new RangeError(`scenario.faults[${k}] names fault ${JSON.stringify(f?.fault)}, which the registry does not have`)
    impl.apply(engine, f.params ?? {}, time(f.at, `scenario.faults[${k}].at`))
    // a copy, because the report is frozen and the caller's own object must not be
    return { fault: f.fault, at: f.at, params: structuredClone(f.params ?? {}) }
  })

  // ---------- endpoints ----------
  const pathByEp = new Map(paths.map((p) => [p.endpoint, p]))
  const eps = spec.endpoints.map((ep) => {
    const retries = ep.safeToRetry ? cfg.retry.max : 0
    return {
      ep, path: pathByEp.get(ep.key), retries, rows: [],
      gen: Array.from({ length: retries + 1 }, () => new Array(N).fill(0)),
      err: new Array(N).fill(0),
      rate: [], errorRate: [], dropped: [], p99Ms: [],
      // later work: messages accepted and not yet done
      backlog: 0,
      // Why empty at first: step 0 has no step before it, so everything reaches every part (engine/thin.js)
      into: new Map(), out: new Map(),
    }
  })
  // Why in steps: a retry of the failed attempts of step i arrives at step i + gap
  const retryGap = stepOf(cfg.retry.delayS)

  // Why `later` is in the key: one (part, op) may be asked both by the request and by a worker afterwards
  const rowKey = (r) => r.part + SEP + r.op + (r.later ? `${SEP}later` : '')
  // Why a function and a cache: the rows depend on which units are in rotation, which only changes when a health check fires
  const routingCache = new Map()
  const rowsFor = (routed) => {
    const key = [...routed.values()].join(',')
    if (routingCache.has(key)) return routingCache.get(key)
    const d2 = flat(routed)
    const paths2 = computePaths(spec, d2)
    const lo = computeCosts(spec0, d2, paths2)
    const hi = cacheRatio === null ? lo : computeCosts(spec1, d2, paths2)
    const perEp = new Map()
    for (const { endpoint, rows } of lo) {
      const m = new Map()
      for (const r of rows) m.set(rowKey(r), { part: r.part, op: r.op, outside: r.role === 'external', later: r.later === true, reads: r.reads === true, volume: r.volume === true, softRead: r.softRead === true, c0: r.count, c1: 0, w0: r.work, w1: 0 })
      perEp.set(endpoint, m)
    }
    for (const { endpoint, rows } of hi) {
      const m = perEp.get(endpoint)
      for (const r of rows) {
        const k = rowKey(r)
        if (m.has(k)) Object.assign(m.get(k), { c1: r.count, w1: r.work })
        else m.set(k, { part: r.part, op: r.op, outside: r.role === 'external', later: r.later === true, reads: r.reads === true, volume: r.volume === true, softRead: r.softRead === true, c0: 0, c1: r.count, w0: 0, w1: r.work })
      }
    }
    // with no cache ratio at all there is only one run: its counts do not move
    const out = new Map()
    const pairs = new Map()
    const plans = new Map()
    for (const [endpoint, m] of perEp) {
      const rows = [...m.values()].map((r) => {
        const hit = groupOfRow.get(r.part + SEP + r.op) ?? null
        const ps = P.get(r.part)
        // Why remembered on the part: a backlog is checked on whatever reads, a server that drains its own queue too
        if (r.reads && ps) ps.reader = true
        return { ...r, c1: cacheRatio === null ? r.c0 : r.c1, w1: cacheRatio === null ? r.w0 : r.w1, gi: hit === null ? -1 : hit.gi, ms: hit?.ms ?? 0, stage: hit?.stage ?? null, soft: ps?.isCache ?? false }
      })
      // the lookup of a cache is its row that does not follow the hit ratio, the biggest one (the `get`; the `set` follows it)
      const byPart = new Map()
      // Why not `volume`: a cache's bytes row is not a lookup, and it can count more calls than the get
      for (const r of rows) if (r.soft && !r.later && !r.volume && r.c0 === r.c1 && (!byPart.has(r.part) || r.c0 > byPart.get(r.part).c0)) byPart.set(r.part, r)
      for (const r of rows) r.lookup = byPart.get(r.part) === r
      out.set(endpoint, rows)
      // Why here: once per routing, so a step only multiplies (engine/held.js)
      const { holders } = lo.find((c) => c.endpoint === endpoint)
      pairs.set(endpoint, heldPairs(rows, holders).filter((p) => P.get(p.server)?.requests))
      plans.set(endpoint, thinPlan(paths2.find((p) => p.endpoint === endpoint), holders, rows, (id) => routed.get(id) ?? 1))
    }
    const routing = { rows: out, pairs, plans }
    routingCache.set(key, routing)
    return routing
  }

  // Why top fraction x the records now: the hot set is the share of the keys that takes most requests (key_skew), and a cache refills
  // by storing those keys one miss at a time. The data a service starts with (initial records) is the size at the peak being judged.
  const hotKeys = spec.keySkew && spec.data ? Math.max(0, spec.keySkew.topFraction * spec.data.entities.reduce((s, e) => s + e.initialRecords, 0)) : 0

  // Why a function: which requests land on a dead unit depends on the limit. A write goes to the primary only, so a dead REPLICA
  // costs it nothing, and a dead primary is already a capacity of 0 for writes (the gate below); everything else is spread over the
  // units, so it loses the dead units' share.
  const reachOf = (g) => {
    if (g.ps.shard === null) return g.ps.hasPrimary && !g.unitScoped ? 1 - g.ps.cutShare : g.ps.reach
    return g.ps.shard.reduce((sum, s) => sum + shardReach(g, s), 0) / g.ps.shard.length
  }

  // the same rule for one shard: a read sent to a dead node not yet out of rotation fails, and so does every read of a shard
  // with no node left
  const shardReach = (g, s) => {
    if (!g.unitScoped) return 1 - g.ps.cutShare
    const routed = g.ps.perShard - s.detected
    return (routed > 0 ? 1 - (s.dead - s.detected) / routed : 0) * (1 - g.ps.cutShare)
  }
  // what one shard can do a second right now: reads by its live nodes, writes only while its primary is up
  const shardNow = (g, s) => (g.unitScoped || !s.primaryDown ? shardCapacity(g.scope, g.perUnit, g.ps.perShard - s.dead) : 0) / g.ps.slow

  // Why a function: capacity is asked for twice in a step when there is later work (what a reader can take, then the queues)
  const capacityNow = (g) => {
    const ps = g.ps
    // Why the least for `everyShard`: every call goes to every shard, so the slowest one sets the pace
    if (ps.shard) return g.everyShard ? Math.min(...ps.shard.map((s) => shardNow(g, s))) : ps.shard.reduce((sum, s) => sum + shardNow(g, s), 0)
    const aliveN = ps.U - ps.dead
    const aliveFrac = ps.U > 0 ? aliveN / ps.U : 0
    // Why as good as unlimited: a store that grows never holds work back; the report shows the slices its load needs
    if (g.grows) return aliveFrac > 0 ? GROWN : 0
    // Why all or nothing: a quorum's rate is the cluster's, and without a majority it answers nothing
    if (ps.majority && aliveN < ps.majority) return 0
    // Why apart: workers that waited for a partition take over from the ones that died (steady.js streamReaders)
    if (g.ceiling !== undefined) return Math.min(g.perUnit * aliveN, g.ceiling) / ps.slow
    if (g.unitScoped) return (g.total * aliveFrac) / ps.slow
    return (g.total * (ps.hasPrimary ? (ps.primaryDown ? 0 : 1) : aliveN > 0 ? 1 : 0)) / ps.slow
  }

  // Why a queue per shard: a shard that is slow, failing over or gone cannot pass its calls to another, so what it cannot take
  // waits or is lost there while the other shards carry on
  const stepShards = (g, demand, rates) => {
    // the same rule as steady.js shardGroup: a limit only copies raise is asked of every shard in full
    const share = g.everyShard ? demand : demand / g.ps.shard.length
    const out = { cap: 0, served: 0, qn: 0, ok: 0, shards: [] }
    let lost = 0
    let arrived = 0
    g.ps.shard.forEach((s, k) => {
      const arrivals = share * shardReach(g, s) * dt
      const cap = shardNow(g, s)
      // on a shared node this kind of work gets its part of the machine, not the whole limit
      const rate = rates ? rates[k] : cap
      const avail = g.shardQ[k] + arrivals
      const served = Math.min(avail, rate * dt)
      let qn = avail - served
      let gone = 0
      if (qn > rate * cfg.queueWaitS) {
        gone = qn - rate * cfg.queueWaitS
        qn = rate * cfg.queueWaitS
      }
      const drop = arrivals > 0 ? Math.min(1, gone / arrivals) : gone > 0 ? 1 : 0
      g.shardQ[k] = qn
      out.cap += cap
      out.served += served
      out.qn += qn
      out.ok += arrivals * (1 - drop)
      // `free`: what this shard alone has left for work passed on by readers
      out.shards.push({ cap, rate, qn, served, ok: arrivals * (1 - drop), drop, free: Math.max(0, cap * dt * (1 - g.ps.cutShare) - served), live: share * shardReach(g, s), servers: g.unitScoped ? Math.max(1, g.ps.perShard - s.dead) : 1 })
      lost += gone
      arrived += arrivals
    })
    out.dropFrac = arrived > 0 ? Math.min(1, lost / arrived) : lost > 0 ? 1 : 0
    // Why not the sums: the shards were each asked the same calls, so a call succeeds, waits and fails once, with the worst shard
    if (g.everyShard) {
      const of = (key) => out.shards.map((s) => s[key])
      Object.assign(out, { cap: Math.min(...of('cap')), served: Math.min(...of('served')), qn: Math.max(...of('qn')), ok: Math.min(...of('ok')), dropFrac: Math.max(...of('drop')) })
    }
    return out
  }

  // ---------- one node for reads and writes ----------
  // Why node time: each kind of work needs (what waits and arrives) / (its limit x dt) of the node in this step. If together
  // they need more than all of it, each gets its part in proportion, so at a constant load the drops settle at the steady
  // engine's 1 - 1 / busy. A limit of 0 (writes with no primary) does no work and takes no time from the others.
  const splitNode = (avail, caps) => {
    const need = avail.reduce((s, a, i) => s + (caps[i] > 0 ? a / (caps[i] * dt) : 0), 0)
    return caps.map((cap, i) => (need > 1 && cap > 0 ? avail[i] / (need * dt) : cap))
  }
  // the rate of each group of the shared parts this step: a number, or one per shard
  const nodeRates = () => {
    const rates = new Array(G.length)
    for (const ps of partList) {
      if (!ps.shared) continue
      if (!ps.shard) {
        const out = splitNode(ps.groups.map((g) => g.q + Dlive[g.index] * dt), ps.groups.map(capacityNow))
        ps.groups.forEach((g, i) => (rates[g.index] = out[i]))
        continue
      }
      for (const g of ps.groups) rates[g.index] = new Array(ps.shard.length)
      ps.shard.forEach((s, k) => {
        const avail = ps.groups.map((g) => g.shardQ[k] + (g.everyShard ? D[g.index] : D[g.index] / ps.shard.length) * shardReach(g, s) * dt)
        splitNode(avail, ps.groups.map((g) => shardNow(g, s))).forEach((rate, i) => (rates[ps.groups[i].index][k] = rate))
      })
    }
    return rates
  }
  // Why: readers pass work to a shared node only in the time its requests leave. Returns the share of the passed-on `units`
  // (per group) that fits on the node (of shard k when split), for group `into`; `of(g)` is that group's step result
  const nodeRoom = (into, of, units) => {
    const ps = into.ps
    // a shard with no primary takes no writes, however idle its nodes are
    if (of(into).cap <= 0) return 0
    let used = 0
    let asked = 0
    for (const g of ps.groups) {
      const { cap, served } = of(g)
      if (cap <= 0) continue
      used += served / (cap * dt)
      asked += units(g) / (cap * dt)
    }
    return asked > 0 ? Math.min(1, Math.max(0, 1 - ps.cutShare - used) / asked) : 1
  }

  // ---------- later work ----------
  // Why decided once: a problem with no later work must not pay for it, and its report must not change
  const laterWork = hasLaterWork(spec)
  // per group, per step: later work offered to it (readers: what arrived) or wanted of it, and what it actually did
  const offered = new Array(G.length).fill(0)
  const done = new Array(G.length).fill(0)
  const waiting = new Array(G.length).fill(0)
  // later work done by each shard of a sharded group, per second: a shard that takes none must not look as busy as the others
  const doneByShard = G.map((g) => (g.ps.shard ? new Array(g.ps.shard.length).fill(0) : null))
  // Why before the queues: a downstream queue on a shared account budget needs to know what the readers will ask of it
  const planReaders = (i) => {
    offered.fill(0)
    done.fill(0)
    waiting.fill(0)
    for (const byShard of doneByShard) byShard?.fill(0)
    const want = new Array(G.length).fill(0)
    const plans = eps.map((e) => {
      const rows = e.rows.filter((r) => r.later && r.gi >= 0).map((r) => ({ gi: r.gi, reads: r.reads, w: r.w0 + (r.w1 - r.w0) * e.h }))
      // the reading one message costs, over all its readers
      const c = rows.reduce((s, r) => s + (r.reads ? r.w : 0), 0)
      // Why only accepted requests: a failed attempt queued nothing, and its retry would otherwise be counted as a second
      // message. Why the previous step's error rate: the readers are planned before the queues (shared limits need their
      // demand), so this step's rate is not known yet; one 100 ms step of lag only shows at the instant the rate changes.
      const accepted = e.attempts * (1 - (i > 0 ? e.err[i - 1] : 0))
      const pending = e.backlog + accepted * dt
      for (const r of rows) {
        if (!r.reads) continue
        want[r.gi] += pending * r.w
        offered[r.gi] += accepted * r.w
      }
      return { e, rows, c, pending, can: 0 }
    })
    // the share of its pending later work each reader group can take, after the requests it serves directly
    const share = want.map((units, gi) => {
      if (units <= 0) return 0
      const g = G[gi]
      const cap = capacityNow(g) * dt
      return Math.min(1, Math.max(0, cap * (1 - g.ps.cutShare) - Math.min(g.q + D[gi] * reachOf(g) * dt, cap)) / units)
    })
    const passOn = new Array(G.length).fill(0)
    for (const plan of plans) {
      if (plan.c <= 0) continue
      // messages the readers could do this step
      for (const r of plan.rows) if (r.reads) plan.can += (plan.pending * r.w * share[r.gi]) / plan.c
      for (const r of plan.rows) if (!r.reads) passOn[r.gi] += plan.can * r.w
    }
    return { plans, share, passOn }
  }

  // Why a split by shard: a message belongs to one shard's keys, so what that shard cannot take waits for that shard and no other
  // does it. An endpoint's messages are split over the first sharded database its later work goes to (`e.held`, kept between steps).
  const splitByShard = (plans) => {
    // units bound for each shard of each group, over all endpoints: they share what the shard has left
    const wanted = new Map()
    const splits = plans.map(({ e, rows, pending }) => {
      const first = rows.find((r) => !r.reads && r.w > 0 && G[r.gi].ps.shard)
      if (!first) return null
      const ps = G[first.gi].ps
      const n = ps.shard.length
      e.held ??= new Array(n).fill(0)
      // what waits for each shard: what it held back and its even share of what just arrived
      const arrived = (pending - e.backlog) / n
      const bound = e.held.map((m) => m + arrived)
      const own = rows.filter((r) => !r.reads && r.w > 0 && G[r.gi].ps === ps)
      for (const r of own) {
        const units = wanted.get(r.gi) ?? new Array(n).fill(0)
        bound.forEach((m, k) => { units[k] += m * r.w })
        wanted.set(r.gi, units)
      }
      return { ps, bound, own }
    })
    return { wanted, splits }
  }

  // Why after the queues: only now is it known what each downstream group has left once the requests are served
  const runReaders = ({ plans, share, passOn }, stepOfGroup) => {
    const free = passOn.map((units, gi) => {
      if (units <= 0 || G[gi].ps.isCache) return 1
      const { cap, served, shards } = stepOfGroup[gi]
      const ps = G[gi].ps
      if (ps.shared) {
        if (!shards) return nodeRoom(G[gi], (g) => stepOfGroup[g.index], (g) => passOn[g.index])
        return Math.min(...ps.shard.map((_, k) => nodeRoom(G[gi], (g) => stepOfGroup[g.index].shards[k], (g) => passOn[g.index] / ps.shard.length)))
      }
      // a sharded database the messages are not split over holds them at the pace of its worst shard
      if (shards) return Math.min(1, ...shards.map((s) => s.free / (units / shards.length)))
      return Math.min(1, Math.max(0, cap * dt * (1 - G[gi].ps.cutShare) - served) / units)
    })
    const { wanted, splits } = splitByShard(plans)
    // the share of the messages bound for shard k that the shard has room for
    const room = (r, k) => {
      const units = wanted.get(r.gi)[k]
      const ps = G[r.gi].ps
      if (ps.shared) return nodeRoom(G[r.gi], (g) => stepOfGroup[g.index].shards[k], (g) => wanted.get(g.index)?.[k] ?? 0)
      return units > 0 ? Math.min(1, stepOfGroup[r.gi].shards[k].free / units) : 1
    }
    plans.forEach(({ e, rows, c, pending, can }, x) => {
      const split = splits[x]
      // the slowest part the readers pass work to holds this endpoint's messages back
      let theta = 1
      for (const r of rows) if (!r.reads && r.w > 0 && G[r.gi].ps !== split?.ps) theta = Math.min(theta, free[r.gi])
      let messages = can * theta
      // the messages each shard takes this step
      let taken = null
      if (split) {
        // Why the readers are shared over what can be done, not over what waits: a stuck shard must not starve the others
        const doable = split.bound.map((m, k) => m * Math.min(1, ...split.own.map((r) => room(r, k))))
        const total = doable.reduce((s, m) => s + m, 0)
        const part = total > 0 ? Math.min(1, messages / total) : 0
        taken = doable.map((m) => m * part)
        messages = total * part
        e.held = split.bound.map((m, k) => Math.max(0, m - taken[k]))
        if (can > 0) theta = messages / can
      }
      e.backlog = c > 0 ? Math.max(0, pending - messages) : pending
      for (const r of rows) {
        if (r.reads) {
          done[r.gi] += (pending * r.w * share[r.gi] * theta) / dt
          if (c > 0) waiting[r.gi] += (e.backlog * r.w) / c
        } else {
          done[r.gi] += (messages * r.w) / dt
          offered[r.gi] += (messages * r.w) / dt
          const byShard = doneByShard[r.gi]
          if (byShard) byShard.forEach((_, k) => { byShard[k] += ((G[r.gi].ps === split?.ps ? taken[k] : messages / byShard.length) * r.w) / dt })
        }
      }
    })
  }

  // ---------- places in the servers ----------
  const holding = partList.filter((ps) => ps.requests)
  // Why one function: step 0 asks it for the calm value (no queue, nothing slow) and every step for its own. It sets on each
  // server the places used now, how long one request is held and which waits take them
  const holdPlaces = (calm) => {
    for (const ps of holding) {
      ps.used = 0
      ps.by.clear()
    }
    for (const e of eps) {
      for (const { row, server, weight, own } of e.pairs) {
        // Why: only requests that got as far as this server ask it for a place. Not less its own refusals, or `perRequestS`
        // (per arriving request) would shrink with them and let in more the next step
        const reach = e.into.get(server) ?? 1
        // Why: a call with no limit in the model takes no time here, unless it is to an outside service
        if (row.gi < 0 && !row.outside) continue
        const ps = P.get(server)
        const ms = row.gi < 0 ? EXTERNAL_MS : row.ms * (calm ? 1 : P.get(row.part).slow)
        const wait = calm || own || row.gi < 0 ? 0 : meanOf[row.gi]
        const used = (e.attempts * reach * row.count * weight * heldMs(own, row.softRead, ms, wait, HOP_MS)) / 1000
        ps.used += used
        if (!own) ps.by.set(row.part, (ps.by.get(row.part) ?? 0) + used)
      }
    }
    for (const ps of holding) ps.perRequestS = D[ps.requests.index] > 0 ? ps.used / D[ps.requests.index] : 0
  }

  // ---------- the loop ----------
  let rowsNow = null
  const D = new Array(G.length)
  // the calls behind that demand: one call may spend several request units, and it is calls that wait (see the wait below)
  const calls = new Array(G.length)
  const Dlive = new Array(G.length)
  const fOf = new Array(G.length)
  const waitOf = new Array(G.length)
  // the mean wait beside the p99: the one the places are held for (queueing.js)
  const meanOf = new Array(G.length)
  // Why served and not just not-dropped: a call behind a stage is made only once the stage takes the request, so one waiting
  // in a full server's queue has not reached the store yet. Above 1 while a queue drains. Why the least, not a product: a
  // part's limits are one visit
  const passOf = new Array(G.length)
  const keepOf = (rows) => rows.reduce((least, r) => Math.min(least, passOf[r.gi]), rows.length > 0 ? Infinity : 1)
  for (let i = 0; i < N; i++) {
    const todo = byStep.get(i)
    if (todo) for (const fn of todo) fn(i)
    if (routingDirty || rowsNow === null) {
      rowsNow = rowsFor(new Map(partList.map((ps) => [ps.id, ps.U - ps.detected])))
      for (const e of eps) {
        e.rows = rowsNow.rows.get(e.ep.key)
        e.pairs = rowsNow.pairs.get(e.ep.key)
        e.plan = rowsNow.plans.get(e.ep.key)
      }
      routingDirty = false
    }
    const t = i * dt
    const inBurst = burst !== null && t >= burst.at && t < burst.at + burst.forS

    // state shared by this step: how many requests land on a dead unit, and how a cache answers
    for (const ps of partList) {
      const routed = ps.U - ps.detected
      ps.lostDead = routed > 0 ? (ps.dead - ps.detected) / routed : 1
      ps.reach = (1 - ps.lostDead) * (1 - ps.cutShare)
      // a cache's miss share: every reason a lookup cannot be answered
      ps.soft = 1 - ps.reach * (1 - ps.lagDrop)
      ps.lookups = 0
    }

    // 1. demand per group: attempts (new requests + retries) x the row's work (request units), which follows the cache's answer
    //    ratio as the row's count of calls does
    D.fill(0)
    calls.fill(0)
    for (const e of eps) {
      // Why per endpoint: a traffic shape such as "sales open: 50 x the holds" raises one endpoint, not the whole service
      e.gen[0][i] = e.ep.peakRps * sc.multiplier * (inBurst && (burst.endpoint === null || burst.endpoint === e.ep.key) ? burst.multiplier : 1)
      let attempts = e.gen[0][i]
      for (let k = 1; k <= e.retries; k++) {
        const src = i - retryGap
        e.gen[k][i] = src >= 0 ? e.gen[k - 1][src] * e.err[src] : 0
        attempts += e.gen[k][i]
      }
      e.attempts = attempts
      let wSum = 0
      let hSum = 0
      for (const r of e.rows) {
        if (!r.lookup) continue
        const ps = P.get(r.part)
        wSum += r.c0
        hSum += r.c0 * ps.warm * (1 - ps.soft)
      }
      e.h = cacheRatio === null ? 0 : cacheRatio * (wSum > 0 ? hSum / wSum : 1)
      for (const r of e.rows) {
        r.count = r.c0 + (r.c1 - r.c0) * e.h
        // the attempts whose call of this row is made: those not refused before it, in the step before
        const made = attempts * rowShare(e.plan, r.part, e.into, e.out)
        // Why later rows are not demand here: they wait for a reader (planReaders), and are never dropped
        if (r.gi >= 0 && !r.later) {
          D[r.gi] += made * (r.w0 + (r.w1 - r.w0) * e.h)
          calls[r.gi] += made * r.count
        }
        if (r.lookup) P.get(r.part).lookups += made * r.c0
      }
    }

    // Why only step 0: there is no step before it to take the held time from
    if (i === 0) holdPlaces(true)

    // 2. each group: capacity, queue, drops, wait. Shared budgets (account caps) are split by demand, requests before later work.
    const pool = new Map()
    for (const g of G) {
      g.reach = reachOf(g)
      Dlive[g.index] = D[g.index] * g.reach
      if (g.shareKey === null) continue
      const p = pool.get(g.shareKey) ?? { rate: 0, queued: 0, passed: 0 }
      p.rate += Dlive[g.index]
      // Why the live queue is kept apart: it is served before later work, like the requests arriving now
      p.queued += g.q / dt
      pool.set(g.shareKey, p)
    }
    const later = laterWork ? planReaders(i) : null
    // Why added to the pool: the readers' calls spend the same shared budget as the requests do
    if (later) {
      for (const g of G) {
        if (g.shareKey !== null) pool.get(g.shareKey).passed += later.passOn[g.index] / dt
      }
    }
    // Why live first: a draining backlog can wait, a request cannot, so later work only ever gets what requests leave
    const sharedCap = (g, total) => {
      const p = pool.get(g.shareKey)
      // no later work on this budget: split by the requests alone
      if (p.passed === 0) return total * (p.rate > 0 ? Dlive[g.index] / p.rate : 1)
      const live = Dlive[g.index] + g.q / dt
      const allLive = p.rate + p.queued
      const passed = later.passOn[g.index] / dt
      // everything fits: split by demand, so every group of the account shows the same busy share
      if (allLive + p.passed <= total) return (total * (live + passed)) / (allLive + p.passed)
      // the requests alone fill the budget: later work gets nothing
      if (allLive >= total) return (total * live) / allLive
      // requests take what they ask; later work shares the rest
      return live + ((total - allLive) * passed) / p.passed
    }
    for (const ps of partList) ps.nextLag = 0
    const rates = nodeRates()
    const stepOfGroup = G.map((g) => {
      const ps = g.ps
      // a sharded database has no shared account budget, so it needs no share of one
      if (ps.shard) {
        const out = stepShards(g, D[g.index], rates[g.index])
        g.q = out.qn
        ps.nextLag = Math.max(ps.nextLag, out.dropFrac)
        return out
      }
      let cap = capacityNow(g)
      if (g.shareKey !== null) cap = sharedCap(g, cap)
      // on a shared node this kind of work gets its part of the machine; `cap` stays the full limit, for the report
      let rate = ps.shared ? rates[g.index] : cap
      // Why the held time of the step before: it depends on this step's queues. A server takes at most places x live copies /
      // held time a second; over that is queued and dropped like over its rate limit
      const placeRate = g === ps.requests && ps.perRequestS > 0 ? (ps.places.perUnit * (ps.U - ps.dead)) / ps.perRequestS : Infinity
      const placeBound = placeRate < rate
      if (placeBound) rate = placeRate
      const arrivals = Dlive[g.index] * dt
      const avail = g.q + arrivals
      const served = Math.min(avail, rate * dt)
      let qn = avail - served
      const qMax = rate * cfg.queueWaitS
      let lost = 0
      if (qn > qMax) {
        lost = qn - qMax
        qn = qMax
      }
      const dropFrac = arrivals > 0 ? Math.min(1, lost / arrivals) : lost > 0 ? 1 : 0
      // Why remembered: the message blames the waits only when the places are what turned requests away
      if (placeBound && lost > 0) ps.filled = true
      g.q = qn
      ps.nextLag = Math.max(ps.nextLag, dropFrac)
      return { cap, rate, served, qn, dropFrac }
    })
    if (later) runReaders(later, stepOfGroup)
    const busyOf = (asked, can) => (can > 0 ? Math.min(BUSY_CAP, asked / can) : asked > 0 ? BUSY_CAP : 0)
    // later work handed to a sharded database spreads over its shards like the requests do
    const shardBusy = (gi, k) => busyOf(stepOfGroup[gi].shards[k].live + doneByShard[gi][k], stepOfGroup[gi].shards[k].cap)
    // Why summed: the same rule as steady.js shareNode. A limit of 0 keeps its own figure and adds nothing to the others,
    // as no such work is done (writes while there is no primary)
    const nodeBusy = []
    for (const ps of partList) {
      if (!ps.shared) continue
      const sums = Array.from({ length: ps.shard ? ps.shard.length : 1 }, (_, k) => ps.groups.reduce((sum, g) => {
        const out = stepOfGroup[g.index]
        const cap = out.shards ? out.shards[k].cap : out.cap
        if (cap <= 0) return sum
        return Math.min(BUSY_CAP, sum + (out.shards ? shardBusy(g.index, k) : busyOf(Dlive[g.index] + done[g.index], cap)))
      }, 0))
      for (const g of ps.groups) nodeBusy[g.index] = sums
    }
    for (const g of G) {
      const ps = g.ps
      const { cap, rate, qn, dropFrac, ok, shards } = stepOfGroup[g.index]
      const aliveFrac = ps.U > 0 ? (ps.U - ps.dead) / ps.U : 0
      // a cache never raises an error: what it cannot answer is a miss (the soft share), so its stage loses nothing
      // the share of this step's requests that fail here; with shards it is summed shard by shard
      const failed = shards && D[g.index] > 0 ? 1 - ok / (D[g.index] * dt) : 1 - g.reach * (1 - dropFrac)
      fOf[g.index] = ps.isCache ? 0 : failed
      // a cache refuses nothing: what it cannot answer is a miss
      const { served } = stepOfGroup[g.index]
      passOf[g.index] = ps.isCache || !(D[g.index] > 0) ? 1 : served / (D[g.index] * dt)
      // Why `done` and not what arrived: a reader working off a backlog is busy with it, and one that is held back is not
      const load = Dlive[g.index] + done[g.index]
      // the busy share of shard k (or of the whole part): the node's sum where the machine is shared
      const busyAt = (k) => (nodeBusy[g.index] && (shards ? shards[k].cap : cap) > 0 ? nodeBusy[g.index][k] : shards ? shardBusy(g.index, k) : busyOf(load, g.grows && cap > 0 ? slicesFor(load, g.perUnit) * g.perUnit : cap))
      const busy = shards ? Math.max(...shards.map((_, k) => busyAt(k))) : busyAt(0)
      const c = g.unitScoped ? Math.max(1, Math.round(g.units * aliveFrac)) : 1
      // Why 0 when units are only dead, not yet out of rotation: those requests fail (they are errors, not slow answers); and a
      // client gives up on a dead cache at once. Only a part with NOTHING left in rotation makes a request wait out the timeout.
      // Why times the units a call spends: the same reason as steady.js waitMs, and the same figure
      const unitsPerCall = calls[g.index] > 0 ? D[g.index] / calls[g.index] : 1
      // Why `drain` apart from `can`: on a shared node the queue empties at this work's part of the machine
      const waitFor = (wait, servers, can, full, queued, drain = can) => Math.max(wait(servers, can / servers, full) * unitsPerCall, queued > 0 ? (queued / drain) * 1000 : 0)
      const nothing = ps.U - ps.detected > 0 || ps.isCache ? 0 : DOWN_WAIT_MS
      // with shards the slowest shard that can still answer sets the wait
      const slowest = (wait) => (cap <= 0 ? nothing : g.grows ? 0 : shards ? Math.max(...shards.map((s, k) => (s.cap > 0 ? waitFor(wait, s.servers, s.cap, busyAt(k), s.qn, s.rate) : 0))) : waitFor(wait, c, cap, busy, qn, rate))
      waitOf[g.index] = slowest(p99WaitMs)
      // a backlog's wait (queued / rate) is a mean already, so only the queue formula changes
      meanOf[g.index] = slowest(meanWaitMs)
      g.demand.push(r12(D[g.index] + offered[g.index]))
      g.capacity.push(r12(g.grows && cap > 0 ? slicesFor(load, g.perUnit) * g.perUnit : cap))
      g.busy.push(r12(busy))
      // Why the backlog shows here: the queue series of a reader is what `drains_within` reads
      g.queue.push(r12(qn + waiting[g.index]))
      g.dropped.push(r12(D[g.index] * fOf[g.index]))
    }

    holdPlaces(false)
    for (const ps of holding) {
      const total = ps.places.perUnit * (ps.U - ps.dead)
      // Why 0 with no copy left: that failure is the lost copies', already counted
      const busy = total > 0 ? Math.min(BUSY_CAP, ps.used / total) : 0
      ps.heldBusy.push(r12(busy))
      if (busy > ps.peak) {
        ps.peak = busy
        ps.waitingFor = biggestWait(ps.by)
      }
    }

    // 3. caches refill: a hot lookup that missed stores its key
    for (const ps of partList) {
      ps.lagDrop = ps.nextLag
      if (ps.isCache && ps.warm < ps.warmCap) {
        const hot = ps.lookups * (cacheRatio ?? 0) * (1 - ps.soft)
        ps.warm += (ps.warmCap - ps.warm) * (hotKeys > 0 ? Math.min(1, (hot * dt) / hotKeys) : 1)
      }
      ps.alive.push(ps.U - ps.dead)
      ps.routed.push(ps.U - ps.detected)
      ps.warmth.push(r12(ps.warm))
    }

    // after the places, which must be of the same requests as this step's demand
    for (const e of eps) throughShares(e.plan, keepOf, e.into, e.out)

    // 4. endpoints: error rate (losses of every stage), p99 along the path, and the failed attempts that come back as retries
    for (const e of eps) {
      const lossOf = new Map()
      const byteLossOf = new Map()
      const own = new Map()
      for (const r of e.rows) {
        // Why later rows are left out: the caller has its answer, so they add no time and no errors
        if (r.later) continue
        // Why still timed: the same reason and figure as steady.js
        if (r.gi < 0) {
          if (r.outside && r.count >= TAIL) own.set(r.part, (own.get(r.part) ?? 0) + (HOP_MS + EXTERNAL_MS) * Math.max(1, Math.ceil(r.count - 1e-9)))
          continue
        }
        const f = fOf[r.gi]
        const losses = r.volume ? byteLossOf : lossOf
        losses.set(r.stage, (losses.get(r.stage) ?? 0) + (r.count <= 1 ? f * r.count : 1 - (1 - f) ** r.count))
        // Why not `volume`: as steady.js, the balancer's time is already counted by its call
        if (r.count >= TAIL && !r.volume) {
          const ms = callMs(r.softRead, r.ms * P.get(r.part).slow, waitOf[r.gi], HOP_MS) * Math.max(1, Math.ceil(r.count - 1e-9))
          own.set(r.part, (own.get(r.part) ?? 0) + ms)
        }
      }
      const survive = keptShare(lossOf, byteLossOf)
      const err = e.path.serving.length === 0 ? 1 : Math.max(0, 1 - survive)
      e.err[i] = err
      e.rate.push(r12(e.attempts))
      e.errorRate.push(r12(err))
      e.dropped.push(r12(e.attempts * err))
      e.p99Ms.push(r12(slowestRouteMs(e.path, own)))
    }
  }

  // ---------- the report ----------
  const parts = partList.map((ps) => {
    const groups = ps.groups.map((g) => ({ limit: g.limit, unit: g.unit, demand: g.demand, capacity: g.capacity, busy: g.busy, queue: g.queue, dropped: g.dropped }))
    const max = (key, f) => Array.from({ length: N }, (_, i) => f(groups.map((g) => g[key][i])))
    return {
      id: ps.id, kind: ps.part.kind, role: ps.part.role, units: ps.U,
      ...(ps.reader && { reader: true }),
      aliveUnits: ps.alive, routedUnits: ps.routed, warmth: ps.isCache ? ps.warmth : null,
      // Why in the busy share too: the places are one more limit of the part
      ...(ps.requests && { held: { busy: ps.heldBusy, full: ps.filled, waitingFor: ps.waitingFor } }),
      busy: max('busy', (v) => Math.max(0, ...v)).map((b, i) => (ps.requests ? Math.max(b, ps.heldBusy[i]) : b)), queue: max('queue', (v) => r12(v.reduce((a, b) => a + b, 0))), dropped: max('dropped', (v) => r12(v.reduce((a, b) => a + b, 0))),
      groups,
    }
  })
  const endpoints = eps.map((e) => ({ key: e.ep.key, targetMs: e.ep.p99Ms, retries: e.retries, rate: e.rate, errorRate: e.errorRate, dropped: e.dropped, p99Ms: e.p99Ms }))
  const first = faultsOut.length === 0 ? null : Math.min(...faultsOut.map((f) => f.at))
  return deepFreeze({
    durationS: cfg.durationS,
    stepMs: cfg.stepMs,
    steps: N,
    model: { health: cfg.health, failover: cfg.failover, retry: cfg.retry, queueWaitS: cfg.queueWaitS, hotKeys: r12(hotKeys), detectS: cfg.health.intervalS * cfg.health.unhealthyThreshold },
    scenario: { multiplier: sc.multiplier, removed: sc.removed, burst: burst ?? null, faults: faultsOut },
    firstFaultS: first,
    parts,
    endpoints,
    events: log.sort((a, b) => a.atS - b.atS),
    unmodelled: structure.unmodelled,
    notes: [
      'a request refused at one stage does not load the parts behind it; a failed call does not stop the calls made beside it',
      'a server holds a request while it waits, so a slow part can fill the servers; workers and functions are not judged on this',
      'a partition cuts only arrows between two named zones; parts with zone null stay reachable, and nobody re-routes',
      'a cache lookup that cannot be answered is a miss that goes to the store, never an error',
      'a caller stops waiting for a slow cache read it can do without, but only lookups the cache drops add load to the store',
      'the hot set a cache refills is top_fraction x the records at the start (the peak being judged), not the records after growth',
      ...(laterWork ? ['work done later waits for its readers and is never dropped; parts they pass it to serve requests first'] : []),
    ],
  })
}

// Why checked with the rest: a burst is "extra load for a while" (a backlog test); a mistake in it must stop the run.
// `endpoint` (optional, 'METHOD path') narrows the burst to one endpoint; left out, every endpoint is raised.
function readBurst(raw, endpointKeys) {
  if (raw === undefined || raw === null) return null
  const endpoint = raw.endpoint ?? null
  if (endpoint !== null && !endpointKeys.includes(endpoint)) throw new RangeError(`burst.endpoint "${endpoint}" is not an endpoint of the problem`)
  return { at: notNegative(raw.at, 'burst.at'), forS: positive(raw.forS, 'burst.forS'), multiplier: positive(raw.multiplier, 'burst.multiplier'), endpoint }
}

module.exports = { runTimeline, TIMELINE_DEFAULTS }
