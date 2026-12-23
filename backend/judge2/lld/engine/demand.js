// What arrives at each part (23 section 6, "Steady load"): the measured calls per request x the requests a second, with
// each cache's hit ratio worked out again for the load, the data size and the cache's state being asked about.
'use strict'

const { mix, addExtras, perCall } = require('../meter/costs')
const { hitRatio } = require('../meter/hitRatio')
const { GROUPS } = require('../meter/workload')
const { spreadsFor } = require('./design')

// Why 0.01: the 99th percentile is a miss when at least 1 request in 100 misses
const P99_SHARE = 0.01
// Why 2 standard deviations: an even split of a sample falls inside them 19 times in 20
const SPLIT_SIGMAS = 2
// Why these kinds: work sent to them after an answer waits in a queue for them
const HANDLERS = new Set(['worker', 'function', 'data-pipeline'])

// How full a cache emptied `since` seconds ago is, 0 to 1. Why this curve: an entry returns when its key is next
// read, and reads arrive at random, so the hot keys come back at their own read rate.
function warmth(cache, skew, readsPerSecond, since) {
  const hot = Math.max(1, cache.keys * skew.topFraction)
  return -Math.expm1((-since * readsPerSecond * skew.topShare) / hot)
}

// The hit ratio of one cache for this load. `lost`: the share of its shards that are gone.
function ratioOf(cache, goals, { multiplier = 1, keys = cache.keys, lost = 0 }) {
  // Why the measured one when nothing changed: the meter already worked it out
  if (multiplier === 1 && keys === cache.keys && lost === 0) return cache.hitRatio
  if (cache.hitRatio === 0) return 0
  return hitRatio({
    keys, ...goals.skew,
    readsPerSecond: cache.readsPerSecond * multiplier,
    entryBytes: cache.entryBytes || 0,
    capacityBytes: cache.memoryBytes === null ? Infinity : cache.memoryBytes * (1 - lost),
    policy: cache.policy,
    ttlSeconds: cache.ttlSeconds,
  })
}

// load: { multiplier, keys?, caches: { [part]: { lost, emptiedFor } } } ->
// [{ name, rps, read, hit, cache, calls, after, path, missCalls, hitCalls }]
// `calls`/`after`: per request at this load; `path`: the calls a 99th-percentile request makes; `hitCalls`: a hit's.
function endpointsAt(costs, goals, load) {
  const ratios = {}
  for (const c of costs.caches) {
    const own = (load.caches || {})[c.part] || {}
    let ratio = ratioOf(c, goals, { multiplier: load.multiplier, keys: load.keys, lost: own.lost || 0 })
    if (own.emptiedFor !== undefined) ratio *= warmth(c, goals.skew, c.readsPerSecond * load.multiplier, own.emptiedFor)
    if (own.lost === 1) ratio = 0
    ratios[c.part] = ratio
  }
  // Why 0 kept at 0: the meter saw the cache hold nothing for these requests
  const ratioAt = (cache) => (cache.hitRatio === 0 ? 0 : ratios[cache.part])
  // The calls per request of one side at this load: a side that reads a further cache is mixed by that one's ratio
  const at = (side) => (side.cache ? both(side.cache) : side)
  // Two sides mixed, `share` of the requests taking the first
  const blend = (a, b, share) => ({ calls: mix(a.calls, b.calls, share), after: mix(a.after, b.after, share) })
  // Why `bypass` apart: requests that never read this cache (they read another one) are not its hits or its misses
  const both = (cache) => {
    const cached = blend(at(cache.hit), at(cache.miss), ratioAt(cache))
    return cache.bypass ? blend(at(cache.bypass.side), cached, cache.bypass.share) : cached
  }
  // The calls a 99th-percentile request makes: a miss at each cache while at least 1 request in 100 gets that far
  const slowPath = (side, reach) => {
    if (!side.cache) return side.calls
    const { bypass } = side.cache
    const reads = reach * (1 - (bypass ? bypass.share : 0))
    const missed = reads * (1 - ratioAt(side.cache))
    if (missed >= P99_SHARE) return slowPath(side.cache.miss, missed)
    if (bypass && reach * bypass.share >= P99_SHARE) return slowPath(bypass.side, reach * bypass.share)
    return slowPath(side.cache.hit, reads * ratioAt(side.cache))
  }
  // The calls of one side with the requests that bypass its cache weighed in
  const weigh = (side, of) => {
    if (!side.cache) return side.calls
    const cached = of(side.cache)
    return side.cache.bypass ? mix(weigh(side.cache.bypass.side, of), cached, side.cache.bypass.share) : cached
  }
  // Why: a request that misses every cache does all the work, which is what a slow answer is explained with
  const allMiss = (side) => weigh(side, (cache) => allMiss(cache.miss))
  return costs.endpoints.map((e) => {
    const rps = goals.peakRps * load.multiplier * e.share
    const out = { name: e.endpoint, rps, read: goals.reads.has(e.endpoint), hit: null, calls: e.calls, after: e.after, path: e.calls, hitCalls: e.calls, cache: null, met: e.met }
    if (!e.cache) return out
    const hitCalls = weigh({ cache: e.cache }, (cache) => at(cache.hit).calls)
    return {
      ...out, cache: e.cache.part, hit: ratioAt(e.cache),
      ...both(e.cache),
      path: slowPath({ cache: e.cache }, 1),
      missCalls: allMiss({ cache: e.cache }),
      hitCalls,
    }
  })
}

// The rows of `set`'s members pooled for each operation and divided evenly among `to(members that got it, operation)`.
function share(rows, set, to) {
  const sums = new Map()
  for (const r of rows.filter((row) => set.includes(row.part))) {
    const sum = sums.get(r.operation) || { operation: r.operation, kind: r.kind, calls: 0, size: 0, got: [] }
    addExtras(sum, r, r.count)
    sum.size += r.count * r.bytes
    sum.got.push(r.part)
    sums.set(r.operation, sum)
  }
  const shared = []
  const done = new Set()
  for (const { got, size, calls, ...sum } of sums.values()) {
    const row = perCall(sum, calls)
    const parts = to(got, row.operation)
    // Why left as they are with nobody to share with: the calls are still made, and fail where they were
    if (!parts.length) continue
    done.add(row.operation)
    shared.push(...parts.map((part) => ({ ...row, part, count: calls / parts.length, bytes: Math.round(size / calls) })))
  }
  return [...rows.filter((r) => !set.includes(r.part) || !done.has(r.operation)), ...shared]
}

// Whether the requests of one entry of `met` made `operation` on `part`
const made = (entry, part, operation) => entry.calls.some(([p, o]) => p === part && o === operation)

// The splits by key among twin stores for one endpoint: [{ operation, members, even }]. A call that every request makes
// on each of them (a copied write, a scatter) is no split and is left as measured. `even`: each request met one member
// only, and the measured shares are within sampling noise of equal ones, so the sample shows no skew.
function splitsOf(design, e) {
  const rows = [...e.calls, ...e.after, ...e.path, ...e.hitCalls, ...(e.missCalls || [])]
  return design.twins.flatMap((set) => [...new Set(rows.filter((r) => set.includes(r.part)).map((r) => r.operation))].flatMap((operation) => {
    const members = set.filter((part) => rows.some((r) => r.part === part && r.operation === operation))
    if (members.length < 2) return []
    const met = (e.met || []).map((m) => members.filter((part) => made(m, part, operation)).length).filter(Boolean)
    if (met.length && met.every((n) => n === members.length)) return []
    // Why still a split when only some requests met two: a few calls on both must not stop one key living on one store
    if (met.some((n) => n > 1)) return [{ operation, members, even: false }]
    // Why distinct requests and not calls: a key asked for again goes to the same store, so it tells nothing new
    const keys = members.map((part) => new Set((e.met || []).filter((m) => made(m, part, operation)).flatMap((m) => m.keys)).size)
    const measured = met.length ? keys : members.map((part) => [...e.calls, ...e.after]
      .filter((r) => r.part === part && r.operation === operation).reduce((sum, r) => sum + r.count, 0))
    const total = measured.reduce((a, b) => a + b, 0)
    // Why at most GROUPS draws: the sample's coarsest key (a path value no request makes, such as a show) has that many
    // values, and a split by it puts them on the stores in no finer steps (meter/workload.js)
    const draws = met.length ? Math.min(total, GROUPS) : GROUPS
    const fair = 1 / members.length
    const band = SPLIT_SIGMAS * Math.sqrt((fair * (1 - fair)) / draws)
    return [{ operation, members, even: measured.every((n) => Math.abs(n / total - fair) <= band) }]
  }))
}

// Why pooled and split again, not as the sample happened to fall: which server or shard a sample request met says
// little about the load. Servers one balancer rule spreads over take equal shares, and one whose copies are all gone
// takes none once the health check has seen it, nor does one the sample never reached (the balancer cannot send to it).
// Twin stores split by key take equal shares unless the sample shows a skew, also when one is down, since its keys go
// nowhere else. Each endpoint also gets `servers` (its lists) and `keyed` (its splits), for the latency and the hot key.
function spread(design, state, endpoints) {
  if (!design.spreads.length && !design.twins.length) return endpoints
  const reached = new Set(endpoints.flatMap((e) => (e.met || []).flatMap((m) => m.calls.map(([part]) => part))))
  const takes = (name) => state.parts.get(name)?.groups.some((g) => g.units || g.dead) && (!reached.size || reached.has(name))
  return endpoints.map((e) => {
    const servers = spreadsFor(design, e, endpoints)
    const keyed = splitsOf(design, e)
    const split = (rows) => {
      const served = servers.reduce((all, set) => share(all, set, () => set.filter(takes)), rows)
      return design.twins.reduce((all, set) => share(all, set, (got, operation) => {
        const found = keyed.find((k) => k.even && k.operation === operation && set.includes(k.members[0]))
        return found ? found.members : []
      }), served)
    }
    return { ...e, servers, keyed, calls: split(e.calls), after: split(e.after), path: split(e.path), hitCalls: split(e.hitCalls), ...(e.missCalls ? { missCalls: split(e.missCalls) } : {}) }
  })
}

// The queue readers of a design: [{ part, perSecond (messages arriving), calls (per message) }].
function consumersOf(costs, endpoints) {
  const arriving = new Map()
  for (const e of endpoints) {
    for (const row of e.after) {
      if (HANDLERS.has(row.kind)) arriving.set(row.part, (arriving.get(row.part) || 0) + e.rps * row.count)
    }
  }
  return [...arriving.keys()].sort().map((part) => {
    const { calls = [], batch } = costs.consumers.find((c) => c.part === part) || {}
    return { part, perSecond: arriving.get(part), calls, ...(batch ? { batch } : {}) }
  })
}

module.exports = { endpointsAt, spread, consumersOf, ratioOf }
