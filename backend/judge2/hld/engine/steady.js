'use strict'
// Why this file exists: the steady half of the HLD engine (22 section 5, "Steady load"). Given the drawing, the work per request
// and a Scenario, it answers four questions for each part and endpoint without any clock or randomness:
//   1. how much is asked of each part (demand = endpoint rate x multiplier x the DeclaredCosts `work`: calls x request units),
//   2. how much each part can do (capacity.yaml: value x units, or a shared account/namespace budget, or a per-partition limit),
//   3. so how busy it is and how much it must drop above 100 %,
//   4. how long a request takes (a M/M/c queue per part, summed along the endpoint's path plus the hops).
// It is split in two so the timeline engine (phase H5) can reuse the per-part maths: `analyseLoad` does 1 to 3 and nothing about
// time; `runSteady` adds 4 and the endpoint figures. It knows no test, no verdict and no kind by name: kinds are rows of ops.js.
const { deepFreeze } = require('../load/freeze')
const { partCapacity, limitsOf, shardsOf } = require('../load/capacity')
const { HIT_RATIO_RE, HOT_SET, r12 } = require('../load/problemSpec')
const { computeCosts, cacheShortfall, withoutLostMemory } = require('../costs')
const { opFor, isKeyed, sharesNode, EXTERNAL_MS } = require('./ops')
const { TAIL, p99WaitMs, meanWaitMs } = require('./queueing')
const { aliveByShard, shardCapacity } = require('./shards')
const { HELD_LIMIT, placesOf, heldPairs, heldMs, callMs, biggestWait } = require('./held')

// Why 1 ms: every call between two parts crosses a network inside one Region; low single-digit ms is the usual cost and a
// round number is easy for a reader to check. Added once per row of DeclaredCosts, because each row is one call.
const HOP_MS = 1
// Why a cap on busy: a part with no units left has capacity 0, and demand / 0 has no usable number (it would not survive JSON).
// 1,000 (100,000 %) is far above any verdict threshold and still a number.
const BUSY_CAP = 1000
// Why 30 s: a request to a part with no units left waits for a timeout; 30 s is the longest request timeout in capacity.yaml
const DOWN_WAIT_MS = 30000
// Why this separator: part ids may contain `-` and `_` but never a NUL, so (part, op) and (part, limit) keys cannot collide
const SEP = '\u0000'

// Why checked here and not trusted: a Scenario is built by code (a test kind) and a bad one gives a wrong verdict silently,
// so a mistake in it must stop the run loudly. RangeError because it is a programming error, not a drawing problem.
function normalizeScenario(scenario, spec, design) {
  const s = scenario ?? {}
  const multiplier = s.multiplier ?? 1
  if (typeof multiplier !== 'number' || !Number.isFinite(multiplier) || multiplier <= 0) {
    throw new RangeError(`scenario.multiplier must be a number above 0, got ${JSON.stringify(multiplier)}`)
  }
  let hotKey = null
  if (s.hotKey !== undefined && s.hotKey !== null) {
    const { endpoint, share } = s.hotKey
    if (!spec.endpoints.some((e) => e.key === endpoint)) throw new RangeError(`scenario.hotKey.endpoint "${endpoint}" is not an endpoint of the problem`)
    if (typeof share !== 'number' || !(share > 0) || share > 1) throw new RangeError(`scenario.hotKey.share must be above 0 and at most 1, got ${JSON.stringify(share)}`)
    hotKey = { endpoint, share }
  }
  const removed = {}
  const ids = new Map(design.parts.map((p) => [p.id, p]))
  // sorted, so the echo in the report is the same whatever order the caller wrote the keys in
  for (const id of Object.keys(s.removed ?? {}).sort()) {
    const n = s.removed[id]
    if (!ids.has(id) || ids.get(id).route === 'source') throw new RangeError(`scenario.removed names "${id}", which is not a part of the drawing`)
    if (!Number.isInteger(n) || n < 0) throw new RangeError(`scenario.removed.${id} must be a whole number from 0, got ${JSON.stringify(n)}`)
    if (n > 0) removed[id] = n
  }
  // Why: how long a spike lasts decides whether a part may use its burst value (load/capacity.js). Left out of the echo when
  // the load is steady, so those reports are as before
  const { lastsS } = s
  if (lastsS !== undefined && !(Number.isFinite(lastsS) && lastsS > 0)) throw new RangeError(`scenario.lastsS must be a number above 0, got ${JSON.stringify(lastsS)}`)
  return { multiplier, hotKey, removed, ...(lastsS !== undefined && { lastsS }) }
}

// Why a copy with every hit ratio at 1: a hot key is, by definition, the key everyone asks for, so after its first request a
// cache holds it and a CDN answers it. Running the SAME costs step on that spec gives the hot key's own count per request
// (cache get 1, database read 0, and 0 at the origin behind a CDN) without a second copy of the cost rules. Where the drawing
// has no cache the costs step already counts the ratio as 0, so the hot key goes to the store: exactly the viral-link failure.
function certainHitSpec(spec) {
  // Why the hot set is dropped too: ONE key fits in any cache, however small
  const hidden = spec.hld.hidden.filter((h) => h.name !== HOT_SET).map((h) => (HIT_RATIO_RE.test(h.name) ? { ...h, value: 1 } : h))
  return { ...spec, hld: { ...spec.hld, hidden } }
}

// Why one function for "how many units are left": removing units (a copy lost, a zone's share lost) is the one thing the
// Scenario does to capacity, and the timeline engine needs the same answer at every step.
// A function is the one kind whose units are also capped by the provider: each function has its own ceiling and the account has
// one (21 section 13, row 31: 250, an estimate). When the functions of a drawing ask for more than the account allows, each gets
// its share of the account's cap.
function functionUnits(design, capacity, removed) {
  const eff = new Map()
  // Why by share key: each cloud service with its own account quota is its own budget; basic functions all share one
  const accounts = new Map() // shareKey -> { total asked, the account's cap, the part ids }
  for (const p of design.parts) {
    if (p.capKind !== 'function') continue
    const perFunction = partCapacity(capacity, p, 'max_environments').total
    const e = Math.min(Math.max(0, p.units - (removed[p.id] ?? 0)), perFunction)
    eff.set(p.id, e)
    const account = partCapacity(capacity, p, 'account_max_environments')
    const a = accounts.get(account.shareKey) ?? accounts.set(account.shareKey, { total: 0, cap: account.total, ids: [] }).get(account.shareKey)
    a.total += e
    a.ids.push(p.id)
  }
  for (const { total, cap, ids } of accounts.values()) {
    if (total > cap) for (const id of ids) eff.set(id, eff.get(id) * (cap / total))
  }
  return eff
}

// Why: a partition of a stream is read by one worker of a group at a time, so workers beyond the partitions wait and add
// nothing. Only for workers fed by streams alone: a queue hands work to any number of them. Workers fed by the same streams
// are one group, and each worker part keeps its share of the partitions. Returns part id -> most workers that can work,
// only for the parts that have more than that.
function streamReaders(design) {
  const byId = new Map(design.parts.map((p) => [p.id, p]))
  const feeds = new Map()
  for (const a of design.arrows) {
    if (byId.get(a.to)?.capKind === 'worker') (feeds.get(a.to) ?? feeds.set(a.to, []).get(a.to)).push(byId.get(a.from))
  }
  const groups = new Map()
  for (const [id, from] of feeds) {
    if (!from.every((p) => p.capKind === 'event_stream')) continue
    const key = from.map((p) => p.id).sort().join(SEP)
    const g = groups.get(key) ?? groups.set(key, { partitions: from.reduce((n, p) => n + (p.sizes.shards ?? 1), 0), workers: [] }).get(key)
    g.workers.push(byId.get(id))
  }
  const caps = new Map()
  for (const { partitions, workers } of groups.values()) {
    const all = workers.reduce((n, w) => n + w.units, 0)
    if (all > partitions) for (const w of workers) caps.set(w.id, (partitions * w.units) / all)
  }
  return caps
}

// Why this is the heart of the steady engine: it is where demand meets capacity, once per (part, limit). `input` is
// { spec, design, paths, costs, capacity } (the outputs of load, route and costs). Returns plain numbers, unrounded, for
// `runSteady` and `breakingPoint` to use; nothing here knows about time.
function analyseLoad(input, scenario) {
  const { spec, design, paths, capacity } = input
  const sc = normalizeScenario(scenario, spec, design)
  // Why only then: a lost cache node takes memory with it, which moves the hit ratio; every other scenario keeps the costs given
  const shrunk = withoutLostMemory(spec, design, sc.removed)
  const costs = shrunk ? computeCosts(spec, shrunk, paths) : input.costs
  const rateOf = new Map(spec.endpoints.map((e) => [e.key, e.peakRps * sc.multiplier]))
  const hotEp = sc.hotKey?.endpoint ?? null

  // 1. Offered work per (part, op), summed over the endpoints (22 section 4: "demand per part = sum of endpoint rate x count").
  //    `byEp` keeps each endpoint's share so a drop can be charged to the endpoint that suffers it.
  // Why indexed by part: step 2 asks "what is asked of THIS part", and scanning every (part, op) per part would repeat work
  const offeredByPart = new Map()
  const slot = (part, op) => {
    let ops = offeredByPart.get(part)
    if (!ops) offeredByPart.set(part, (ops = new Map()))
    let s = ops.get(op)
    if (!s) ops.set(op, (s = { part, op, demand: 0, calls: 0, byEp: new Map(), hotRate: 0 }))
    return s
  }
  for (const c of costs) {
    const rate = rateOf.get(c.endpoint)
    for (const row of c.rows) {
      const s = slot(row.part, row.op)
      // `work`, not `count`: a limit is spent in request units, and a big item spends several (costs/)
      const d = rate * row.work
      s.demand += d
      s.calls += rate * row.count
      s.byEp.set(c.endpoint, (s.byEp.get(c.endpoint) ?? 0) + d)
    }
  }
  // the hot key's own units per second on each (part, op): the hot endpoint's rate x the key's share x the hot key's work
  if (hotEp !== null) {
    const hotCosts = computeCosts(certainHitSpec(spec), design, paths).find((c) => c.endpoint === hotEp)
    const rate = rateOf.get(hotEp) * sc.hotKey.share
    for (const row of hotCosts.rows) slot(row.part, row.op).hotRate += rate * row.work
  }

  const fnUnits = functionUnits(design, capacity, sc.removed)
  const readers = streamReaders(design)
  const unmodelled = []
  const partsOut = []
  const groupOf = new Map() // (part, op) -> { group, ms }, for the endpoint step
  const pools = new Map() // shareKey -> { demand, total }, one budget for every part that shares it

  // 2. Group each part's ops by the limit they spend, and work out what the part can do on each.
  for (const part of design.parts) {
    if (part.route === 'source' || part.capKind === null) continue
    const removed = sc.removed[part.id] ?? 0
    // Why the majority for a quorum kind: 2 of 3 members go on serving, 1 of 3 cannot
    const down = part.units - removed <= (capacity.kinds[part.capKind].quorum ? Math.floor(part.units / 2) : 0)
    // null for a part in one piece, so a database with 1 shard takes the very same path as before shards counted
    const shards = shardsOf(capacity, part.capKind, part.sizes)
    const alive = shards > 1 ? aliveByShard(shards, part.units / shards, removed) : null
    const groups = new Map()
    for (const s of offeredByPart.get(part.id)?.values() ?? []) {
      const entry = opFor(part.capKind, s.op)
      let g = entry === null ? undefined : groups.get(entry.limit)
      if (!g) {
        // capacity.yaml is read once per (part, limit), not once per op
        const cap = entry === null ? null : partCapacity(capacity, part, entry.limit, { lastsS: sc.lastsS })
        if (cap === null) {
          unmodelled.push({ part: part.id, op: s.op })
          continue
        }
        let total
        let units = null
        if (cap.scope === 'unit') {
          // Why a share for a limit that follows partitions (search indexing): every copy of a shard does its work, so the count
          // of shards is what carries it, and losing a node costs the same share of that as of the part's nodes
          const byShards = limitsOf(capacity, part.capKind, part.service)[entry.limit].scalesWith === 'partitions'
          units = part.capKind === 'function' ? fnUnits.get(part.id) : byShards ? (cap.units * Math.max(0, part.units - removed)) / part.units : Math.max(0, cap.units - removed)
          total = cap.perUnit * Math.min(units, readers.get(part.id) ?? Infinity)
        } else total = cap.total
        g = {
          limit: entry.limit, unit: cap.unit, scope: cap.scope, estimate: cap.estimate, perUnit: cap.perUnit, units, total,
          // Why kept: the timeline loses workers one by one, and the rest may take over the partitions up to this
          ...(readers.has(part.id) && { ceiling: cap.perUnit * readers.get(part.id), readers: readers.get(part.id) }),
          shareKey: cap.shareKey, grows: cap.grows === true, everyShard: cap.everyShard === true, ops: [], demand: 0, calls: 0, byEp: new Map(), hotCold: 0, hotRate: 0,
        }
        groups.set(entry.limit, g)
      }
      g.ops.push({ op: s.op, demand: s.demand })
      g.demand += s.demand
      g.calls += s.calls
      for (const [ep, d] of s.byEp) g.byEp.set(ep, (g.byEp.get(ep) ?? 0) + d)
      g.hotRate += s.hotRate
      // what the hot endpoint's hot requests would have counted at the average hit ratio, to take them out of the even spread
      if (hotEp !== null) g.hotCold += (s.byEp.get(hotEp) ?? 0) * sc.hotKey.share
      groupOf.set(part.id + SEP + s.op, { group: g, ms: entry.ms, stage: `${part.capKind}:${s.op}` })
    }
    for (const g of groups.values()) {
      // a part with no units left asks nothing of a shared budget: its requests are all lost before they reach it
      if (g.shareKey !== null && !down) {
        const pool = pools.get(g.shareKey) ?? { demand: 0, total: g.total }
        pool.demand += g.demand
        pools.set(g.shareKey, pool)
      }
    }
    partsOut.push({ part, removed, down, groups, alive })
  }

  // 3. Busy share and drops, now that every shared pool knows its total demand.
  for (const { part, down, groups, alive } of partsOut) {
    for (const g of groups.values()) {
      const pool = g.shareKey === null ? null : pools.get(g.shareKey)
      const demand = pool && !down ? pool.demand : g.demand
      // a part with no units left can carry nothing, whatever its shared budget holds. A store that grows with load has as many
      // slices as the demand needs, so it is never over its limit in total
      const total = down ? 0 : g.grows ? slicesFor(g.demand, g.perUnit) * g.perUnit : pool ? pool.total : g.total
      g.pooledDemand = pool && !down ? pool.demand : null
      g.shown = total
      g.aggBusy = total > 0 ? demand / total : demand > 0 ? BUSY_CAP : 0
      // a request over capacity is dropped, and the drop is spread evenly over everyone who asked
      g.dropFraction = demand > total ? (demand - total) / demand : 0
      g.hotUnit = null
      g.hotDropFraction = 0
      // where the hot key would land: { capacity of its owner, servers in that owner's queue, ways the other traffic splits }
      let owner = null
      if (alive !== null && !down) owner = shardGroup(g, alive, demand)
      // one key lives on one unit (a cache node, a table partition)
      else if (isKeyed(part.capKind) && g.scope === 'unit' && g.units > 0) owner = { capacity: g.perUnit, servers: 1, split: g.units }
      // the rest of the traffic spreads evenly, the hot key lands on its owner on top of that share, and what the owner cannot
      // carry is dropped
      // one file of a store that grows: the other files move to other slices, so only its own requests count against one
      if (g.grows && !down) owner = { capacity: g.perUnit, servers: 1, split: Infinity }
      if (hotEp !== null && g.hotRate > 0 && owner !== null) {
        const unitDemand = Math.max(0, g.demand - g.hotCold) / owner.split + g.hotRate
        const excess = Math.max(0, unitDemand - owner.capacity)
        g.hotUnit = { demand: unitDemand, capacity: owner.capacity, servers: owner.servers, busy: unitDemand / owner.capacity, excess }
        const hotAsked = g.byEp.get(hotEp) ?? 0
        g.hotDropFraction = hotAsked > 0 ? Math.min(1, excess / hotAsked) : 0
      }
      g.busy = Math.min(BUSY_CAP, Math.max(g.aggBusy, g.hotUnit?.busy ?? 0))
      // the two overloads overlap (the hot unit is part of the whole), so the larger one is what is lost, not their sum
      g.dropped = Math.max(g.demand * g.dropFraction, g.hotUnit?.excess ?? 0)
      g.down = down
    }
    // Why after the loop: the sum needs every limit of the part first. A part that is down is already at the cap on all of them
    if (!down && sharesNode(part.capKind)) shareNode([...groups.values()], alive, hotEp)
  }
  // Why costs and cacheDesign go back: the endpoint figures and the shortfall note must use the same memory as the demand did
  const load = { scenario: sc, rateOf, parts: partsOut, groupOf, unmodelled, costs, cacheDesign: shrunk ?? design }
  // Why last: how long a request is held depends on the queues of the parts it waits for, known only now
  fillPlaces(load, capacity)
  return load
}

// Why: the places of each server, as one more limit (engine/held.js). Sets `held` on the part and, when more places are asked
// than the live copies have, drops that share of its requests, as a rate limit does (the larger loss of the two counts)
function fillPlaces({ scenario: sc, rateOf, parts, groupOf, costs }, capacity) {
  const holders = new Map()
  for (const p of parts) {
    const places = p.down ? null : placesOf(capacity, p.part)
    const group = places === null ? undefined : p.groups.get(places.requestLimit)
    if (group) holders.set(p.part.id, { p, group, places, used: 0, by: new Map() })
  }
  if (holders.size === 0) return
  const cacheIds = new Set(parts.filter((p) => p.part.role === 'cache').map((p) => p.part.id))
  for (const c of costs) {
    const rate = rateOf.get(c.endpoint)
    for (const { row, server, weight, own } of heldPairs(c.rows, c.holders)) {
      const h = holders.get(server)
      if (!h) continue
      const hit = groupOf.get(row.part + SEP + row.op)
      if (!hit && row.role !== 'external') continue
      // Why 0 for a dead cache: a client gives up on it at once (the same rule as the timeline)
      // Why the mean: Little's law (queueing.js). Not thinned here as the timeline does: the places and the waits would depend
      // on each other, and at rest nothing is refused, so both engines agree
      const wait = hit && !own && !(hit.group.down && cacheIds.has(row.part)) ? heldWaitMs(hit.group, sc) : 0
      const used = (rate * row.count * weight * heldMs(own, row.softRead, hit ? hit.ms : EXTERNAL_MS, wait, HOP_MS)) / 1000
      h.used += used
      if (!own) h.by.set(row.part, (h.by.get(row.part) ?? 0) + used)
    }
  }
  for (const { p, group, places, used, by } of holders.values()) {
    const total = places.perUnit * group.units
    const busy = total > 0 ? Math.min(BUSY_CAP, used / total) : BUSY_CAP
    p.held = { used, total, busy, waitingFor: biggestWait(by) }
    if (busy > 1) {
      group.dropFraction = Math.max(group.dropFraction, 1 - 1 / busy)
      group.dropped = Math.max(group.dropped, group.demand * group.dropFraction)
    }
  }
}

// Why: the limits of such a kind are shares of one machine, so a node is as busy as their SUM: writes / write limit on every node
// of the shard (the primary does them, each replica replays them) plus reads and searches spread over the nodes. A part that fits
// each limit apart can still be over together. Over 100 %, every kind of work loses the same share. Each shard is judged alone,
// and so is the shard a hot key lands on. `nodeShare` keeps each limit's part of the sum, for the message.
function shareNode(groups, alive, hotEp) {
  // an unsplit part is one "shard" that takes all the demand and whose capacity is the one already worked out
  const shards = alive ?? [null]
  const capOf = (g, nodes) => (nodes === null ? g.shown : shardCapacity(g.scope, g.perUnit, nodes))
  const shareOf = (g) => (alive === null || g.everyShard ? g.demand : g.demand / alive.length)
  // a lost shard can do nothing: any work for it is at the cap
  const sharesOn = (units, caps) => units.map((u, i) => (caps[i] > 0 ? u / caps[i] : u > 0 ? BUSY_CAP : 0))
  const sum = (list) => Math.min(BUSY_CAP, list.reduce((a, b) => a + b, 0))
  const lossOf = (busy) => (busy > 1 ? 1 - 1 / busy : 0)

  const units = groups.map(shareOf)
  const lost = groups.map(() => 0)
  let worst = null
  let queue = { busy: 0, nodes: 1 }
  for (const nodes of shards) {
    const shares = sharesOn(units, groups.map((g) => capOf(g, nodes)))
    const busy = sum(shares)
    groups.forEach((g, i) => {
      const excess = units[i] * (nodes === 0 ? 1 : lossOf(busy))
      // as in shardGroup: a search is asked of every shard, so the largest loss counts, not the sum
      lost[i] = g.everyShard && alive !== null ? Math.max(lost[i], excess) : lost[i] + excess
    })
    if (worst === null || busy > worst.busy) worst = { busy, shares }
    if (nodes !== 0 && busy >= queue.busy) queue = { busy, nodes: nodes ?? 1 }
  }
  groups.forEach((g, i) => {
    g.aggBusy = worst.busy
    g.nodeShare = worst.shares[i]
    g.dropFraction = g.demand > 0 ? lost[i] / g.demand : 0
    if (alive !== null) g.queue = { busy: queue.busy, servers: g.scope === 'unit' ? queue.nodes : 1 }
  })

  // the hot key's reads and writes land on the same shard, on top of its even share of the rest: that node's sum, on the
  // smallest shard still there (the worst case, as in shardGroup)
  const live = alive?.filter((n) => n > 0) ?? []
  if (live.length > 0 && groups.some((g) => g.hotRate > 0)) {
    const nodes = Math.min(...live)
    const hotUnits = groups.map((g) => (g.everyShard ? g.demand : Math.max(0, g.demand - g.hotCold) / alive.length + g.hotRate))
    const caps = groups.map((g) => capOf(g, nodes))
    const shares = sharesOn(hotUnits, caps)
    const busy = sum(shares)
    groups.forEach((g, i) => {
      const excess = hotUnits[i] * lossOf(busy)
      g.hotUnit = { demand: hotUnits[i], capacity: caps[i], servers: g.scope === 'unit' ? nodes : 1, busy, excess }
      const hotAsked = g.byEp.get(hotEp) ?? 0
      g.hotDropFraction = hotAsked > 0 ? Math.min(1, excess / hotAsked) : 0
      if (busy > worst.busy) g.nodeShare = shares[i]
    })
  }
  for (const g of groups) {
    g.busy = Math.min(BUSY_CAP, Math.max(g.aggBusy, g.hotUnit?.busy ?? 0))
    g.dropped = Math.max(g.demand * g.dropFraction, g.hotUnit?.excess ?? 0)
  }
}

// Why one rule for "which limit is named": the limits of one shared node are all equally busy, so the one with the largest part
// of that sum is the one to name. Used by the report and the breaking point, so they name the same limit.
const busier = (g, busy, top, topBusy) => top === null || busy > topBusy || (busy === topBusy && g.nodeShare > top.nodeShare)

// Why one rule, shared with the timeline engine: a store that grows by itself has the fewest whole slices that carry the demand
// (at least one). A reader can check it: 2,400 writes a second on slices of 1,000 is 3 slices, 80 % busy.
const slicesFor = (demand, perSlice) => Math.max(1, Math.ceil(demand / perSlice - 1e-9))

// Why its own function: a part split into shards is judged shard by shard. Each takes an equal share of the demand (rows are
// split by key) and can only be served by its own nodes, so the busiest shard sets `busy` and every shard's excess is dropped.
// A limit that only copies raise (`everyShard`, a word search) is different: each call is sent to every shard, so each takes all
// of the demand, the part carries what its weakest shard carries, and no one shard is the home of a hot key.
// Changes `g` and returns where a hot key would land: the weakest shard that is still there (the worst case).
function shardGroup(g, alive, demand) {
  const share = g.everyShard ? demand : demand / alive.length
  let total = g.everyShard ? Infinity : 0
  let dropped = 0
  let worst = 0
  // the queue of the busiest shard still there: a lost shard fails its requests, it does not make them wait in a queue
  let queue = { busy: 0, servers: 1 }
  let owner = null
  for (const nodes of alive) {
    const capacity = shardCapacity(g.scope, g.perUnit, nodes)
    const servers = g.scope === 'unit' ? nodes : 1
    const busy = capacity > 0 ? share / capacity : share > 0 ? BUSY_CAP : 0
    total = g.everyShard ? Math.min(total, capacity) : total + capacity
    // a call that any shard refuses fails once, so with every shard asked the largest excess is the loss, not the sum
    const excess = Math.max(0, share - capacity)
    dropped = g.everyShard ? Math.max(dropped, excess) : dropped + excess
    worst = Math.max(worst, busy)
    if (capacity > 0 && busy >= queue.busy) queue = { busy, servers }
    if (capacity > 0 && (owner === null || capacity < owner.capacity)) owner = { capacity, servers, split: alive.length }
  }
  g.shown = total
  g.aggBusy = worst
  g.dropFraction = demand > 0 ? dropped / demand : 0
  g.queue = queue
  g.lost = alive.some((nodes) => nodes === 0)
  return g.everyShard ? null : owner
}

// Why a function for the endpoint's own drop share in a group: a drop from overload falls on everyone alike, but the hot
// partition's excess falls on the hot endpoint alone; the larger of the two is that endpoint's loss in this group.
const dropFor = (group, endpoint, hotEp) => Math.max(group.dropFraction, endpoint === hotEp ? group.hotDropFraction : 0)

// Why its own function, shared with the timeline: a call passes each stage once. Its bytes are a second limit of the same part,
// not a second visit, so a lost unit or a full network card is not counted twice: the larger of the two losses is kept.
function keptShare(lossOf, byteLossOf) {
  let keep = 1
  const callLoss = new Map()
  for (const [stage, loss] of lossOf) {
    const l = Math.min(1, loss)
    keep *= 1 - l
    const kind = stage.slice(0, stage.indexOf(':'))
    callLoss.set(kind, Math.max(callLoss.get(kind) ?? 0, l))
  }
  for (const [stage, loss] of byteLossOf) {
    const call = callLoss.get(stage.slice(0, stage.indexOf(':'))) ?? 0
    // Capped before the comparison: summed shares can round to just over 1, and a full loss of both would divide 0 by 0
    const l = Math.min(1, loss)
    if (l > call) keep *= (1 - l) / (1 - call)
  }
  return keep
}

// Why cached on the group: the same group answers for every op and endpoint that spends it, and Erlang C loops over c.
// The wait of the hot unit is a queue of one (M/M/1): the hot key is served by one unit, so the copies do not help it.
function waitMs(group, endpoint, sc) {
  if (group.down) return DOWN_WAIT_MS
  if (group.waitMs === undefined) {
    const [c, mu, rho] = queueOf(group)
    // Why times the units a call spends: `mu` is in request units, but it is calls that queue, and one that spends 10 units keeps the
    // copy busy 10 times as long. The wait grows in step with that service time (queueing.js), so the average is a plain factor.
    const unitsPerCall = group.calls > 0 ? group.demand / group.calls : 1
    // Why no queue for a store that grows: it adds slices before requests pile up on the ones it has
    group.waitMs = group.grows ? 0 : p99WaitMs(c, mu, rho) * unitsPerCall
    group.hotWaitMs = group.hotUnit ? p99WaitMs(group.hotUnit.servers, group.perUnit, group.hotUnit.busy) * unitsPerCall : 0
  }
  // the hot key's requests only set the endpoint's p99 when they are at least 1 % of its requests
  const hotCounts = group.hotUnit !== null && endpoint === sc.hotKey?.endpoint && sc.hotKey.share >= TAIL
  return hotCounts ? Math.max(group.waitMs, group.hotWaitMs) : group.waitMs
}

// Why beside waitMs, with the same queue: the mean wait one call holds its server's place for (held.js)
function heldWaitMs(group, sc) {
  if (group.down) return DOWN_WAIT_MS
  if (group.grows) return 0
  const [c, mu, rho] = queueOf(group)
  const unitsPerCall = group.calls > 0 ? group.demand / group.calls : 1
  return meanWaitMs(c, mu, rho) * unitsPerCall
}

// Why one reading of the group's queue: the p99 and the mean must be of the same queue
function queueOf(group) {
  // a sharded part's queue is its busiest shard's (`group.queue`, shardGroup)
  const c = group.queue ? group.queue.servers : group.scope === 'unit' ? Math.max(1, Math.round(group.units)) : 1
  const mu = group.queue || group.scope === 'unit' ? group.perUnit : group.total
  return [c, mu, group.queue ? group.queue.busy : group.aggBusy]
}

// Why a function of its own: the timeline engine (H5) sums an endpoint's p99 along its path at every step, and it must do so
// the same way the steady engine does, so the rule lives once. `own` maps a part to its own time on the endpoint (ms).
// The p99 of the endpoint is its slowest route: parts in a row add up, parts side by side (three server groups behind one
// balancer) do not, because a request goes to one of them. So: the longest chain of front parts to a serving part (the
// paths come in order, sources first), then everything that serving part calls, one after the other; the slowest serving part
// sets the figure. Behind a CDN this is the miss route, the one the slowest 1 % take.
function slowestRouteMs(path, own) {
  const incoming = new Map()
  for (const e of path.edges) (incoming.get(e.to) ?? incoming.set(e.to, []).get(e.to)).push(e.from)
  const dist = new Map()
  for (const n of path.nodes) {
    let before = 0
    for (const from of incoming.get(n.part) ?? []) before = Math.max(before, dist.get(from) ?? 0)
    dist.set(n.part, n.as === 'client' ? 0 : before + (own.get(n.part) ?? 0))
  }
  let p99 = 0
  for (const sv of path.serving) {
    const below = sv.calls.reduce((sum, c) => sum + (own.get(c.part) ?? 0), 0)
    p99 = Math.max(p99, dist.get(sv.part) + below)
  }
  return p99
}

// Why this is the public steady entry point: one call gives everything a test needs (the plan's EngineReport for a steady load).
// Pure: the same input gives a deep-equal, frozen report. Latency model: see queueing.js. An endpoint's p99 is the SUM of the
// p99 of the parts along its slowest route (see the comment where it is summed), each row costing the hop, the part's unloaded
// p99 (ops.js) and the queue wait at the part's busy share. Summing p99s over-states a true p99, which keeps a design from
// passing on optimism.
function runSteady(input, scenario) {
  const { spec } = input
  const load = analyseLoad(input, scenario)
  const { costs } = load
  const sc = load.scenario
  const hotEp = sc.hotKey?.endpoint ?? null
  const costsByEp = new Map(costs.map((c) => [c.endpoint, c]))
  const pathByEp = new Map(input.paths.map((p) => [p.endpoint, p]))

  const endpoints = spec.endpoints.map((ep) => {
    // Loss per stage. A stage is the same kind doing the same op (the three server groups behind one balancer, or the cache's
    // gets): a request goes to ONE of the parts in it, so their losses ADD, each weighted by the share of requests it takes.
    // Different stages are visited one after the other, so their keep shares MULTIPLY.
    const lossOf = new Map()
    const byteLossOf = new Map()
    // each part's own time on this endpoint: the sum of its rows that at least 1 % of requests reach (a branch fewer requests
    // take cannot set the p99); every row is one call, so it costs the hop, the part's unloaded p99 (ops.js) and the queue wait
    const own = new Map()
    const lines = []
    for (const row of costsByEp.get(ep.key)?.rows ?? []) {
      const hit = load.groupOf.get(row.part + SEP + row.op)
      // Why `later` rows are left out: the answer has gone by then, so they add no time and no errors (they still load the part)
      if (row.later) continue
      // Why still timed: an outside service has no limit to fill, but a request that waits for it takes its time
      if (!hit) {
        if (row.role === 'external' && row.count >= TAIL) own.set(row.part, (own.get(row.part) ?? 0) + (HOP_MS + EXTERNAL_MS) * Math.max(1, Math.ceil(row.count - 1e-9)))
        continue
      }
      // errors: with count below 1 only that share of the requests visits the part, and a visit is lost with the part's drop
      // share; a request that visits it `count` times above 1 must survive every visit
      const f = dropFor(hit.group, ep.key, hotEp)
      const losses = row.volume ? byteLossOf : lossOf
      losses.set(hit.stage, (losses.get(hit.stage) ?? 0) + (row.count <= 1 ? f * row.count : 1 - (1 - f) ** row.count))
      // Why not `volume`: the balancer's time is already counted by its call
      if (row.count >= TAIL && !row.volume) {
        const ms = callMs(row.softRead, hit.ms, waitMs(hit.group, ep.key, sc), HOP_MS) * Math.max(1, Math.ceil(row.count - 1e-9))
        own.set(row.part, (own.get(row.part) ?? 0) + ms)
        lines.push({ part: row.part, op: row.op, count: row.count, ms: r12(ms) })
      }
    }

    // The p99 of the endpoint is its slowest route (see slowestRouteMs)
    const path = pathByEp.get(ep.key)
    const p99 = slowestRouteMs(path, own)

    const rate = load.rateOf.get(ep.key)
    // an endpoint no part serves has no route at all: every request fails (the shape rules report why, in phase H6)
    const survive = keptShare(lossOf, byteLossOf)
    const errorRate = path.serving.length === 0 ? 1 : Math.max(0, 1 - survive)
    return {
      key: ep.key,
      served: path.serving.length > 0,
      rate: r12(rate),
      p99Ms: r12(p99),
      targetMs: ep.p99Ms,
      withinTarget: path.serving.length > 0 && r12(p99) <= ep.p99Ms,
      errorRate: r12(errorRate),
      dropped: r12(rate * errorRate),
      path: lines,
    }
  })

  let busiest = null
  const parts = load.parts.map(({ part, removed, down, groups, alive, held }) => {
    let top = null
    let dropped = 0
    const groupsOut = [...groups.values()].map((g) => {
      if (busier(g, g.busy, top, top?.busy)) top = g
      dropped += g.dropped
      return {
        limit: g.limit,
        unit: g.unit,
        scope: g.scope,
        // Why only when split: the check then says that more shards add no searches (checks/underBusy.js)
        ...(g.everyShard && (part.sizes.shards ?? 1) > 1 && { everyShard: true }),
        ...(g.readers !== undefined && { readers: r12(g.readers) }),
        estimate: g.estimate,
        ops: g.ops.map((o) => ({ op: o.op, demand: r12(o.demand) })),
        demand: r12(g.demand),
        pooledDemand: g.pooledDemand === null ? null : r12(g.pooledDemand),
        units: g.units === null ? null : r12(g.units),
        capacity: r12(g.shown),
        busy: r12(g.busy),
        // Why only on a shared node: this limit's part of `busy`, so a message can show what adds up
        ...(g.nodeShare !== undefined && { nodeShare: r12(g.nodeShare) }),
        hotUnit: g.hotUnit === null ? null : { demand: r12(g.hotUnit.demand), capacity: g.hotUnit.capacity, busy: r12(g.hotUnit.busy) },
        dropped: r12(g.dropped),
      }
    })
    // Why: the places are one more limit of the part, so they set its busy share and name when they are the fullest
    const full = held !== undefined && held.busy > (top === null ? 0 : top.busy)
    const out = {
      id: part.id,
      kind: part.kind,
      role: part.role,
      units: part.units,
      removed,
      down,
      busy: full ? r12(held.busy) : top === null ? 0 : r12(top.busy),
      limit: full ? HELD_LIMIT : top === null ? null : top.limit,
      over: full ? r12(held.busy) > 1 : top !== null && r12(top.busy) > 1,
      ...(held && { held: { used: r12(held.used), total: r12(held.total), busy: r12(held.busy), waitingFor: held.waitingFor } }),
      dropped: r12(dropped),
      groups: groupsOut,
    }
    // only when a whole shard is gone while others live: the reason texts must say so instead of printing a huge percentage
    const shardsLost = down || alive === null ? 0 : alive.filter((nodes) => nodes === 0).length
    if (shardsLost > 0) Object.assign(out, { shards: alive.length, shardsLost })
    if (top !== null && (busiest === null || out.busy > busiest.busy)) busiest = { part: part.id, limit: out.limit, busy: out.busy, over: out.over }
    return out
  })

  // Why only when short: the checks explain a busy store with it, and a report without it is unchanged
  const cacheShort = cacheShortfall(spec, load.cacheDesign, input.paths)
  return deepFreeze({ scenario: sc, endpoints, parts, busiest, unmodelled: load.unmodelled, ...(cacheShort && { cacheShort }) })
}

module.exports = { analyseLoad, runSteady, keptShare, busier, slicesFor, slowestRouteMs, normalizeScenario, HOP_MS, BUSY_CAP, DOWN_WAIT_MS }
