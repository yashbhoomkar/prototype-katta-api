// What arrives at each part (23 section 6, "Steady load"): the measured calls per request x the requests a second, with
// each cache's hit ratio worked out again for the load, the data size and the cache's state being asked about.
'use strict'

const { mix } = require('../meter/costs')
const { hitRatio } = require('../meter/hitRatio')

// Why 0.01: the 99th percentile is a miss when at least 1 request in 100 misses
const P99_SHARE = 0.01
// Why these kinds: work sent to them after an answer waits in a queue for them
const HANDLERS = new Set(['worker', 'function'])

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
  const both = (cache) => {
    const [hit, miss, ratio] = [at(cache.hit), at(cache.miss), ratioAt(cache)]
    return { calls: mix(hit.calls, miss.calls, ratio), after: mix(hit.after, miss.after, ratio) }
  }
  // The calls a 99th-percentile request makes: a miss at each cache while at least 1 request in 100 gets that far
  const slowPath = (side, reach) => {
    if (!side.cache) return side.calls
    const missed = reach * (1 - ratioAt(side.cache))
    return missed >= P99_SHARE ? slowPath(side.cache.miss, missed) : slowPath(side.cache.hit, reach * ratioAt(side.cache))
  }
  // Why: a request that misses every cache does all the work, which is what a slow answer is explained with
  const allMiss = (side) => (side.cache ? allMiss(side.cache.miss) : side.calls)
  return costs.endpoints.map((e) => {
    const rps = goals.peakRps * load.multiplier * e.share
    const out = { name: e.endpoint, rps, read: goals.reads.has(e.endpoint), hit: null, calls: e.calls, after: e.after, path: e.calls, hitCalls: e.calls, cache: null }
    if (!e.cache) return out
    const hitCalls = at(e.cache.hit).calls
    return {
      ...out, cache: e.cache.part, hit: ratioAt(e.cache),
      ...both(e.cache),
      path: slowPath({ cache: e.cache }, 1),
      missCalls: allMiss({ cache: e.cache }),
      hitCalls,
    }
  })
}

// The rows of `set`'s members pooled for each operation and divided evenly among `to(members that got it)`.
function share(rows, set, to) {
  const sums = new Map()
  for (const r of rows.filter((row) => set.includes(row.part))) {
    const sum = sums.get(r.operation) || { operation: r.operation, kind: r.kind, count: 0, size: 0, got: [] }
    sum.count += r.count
    sum.size += r.count * r.bytes
    sum.got.push(r.part)
    sums.set(r.operation, sum)
  }
  const shared = []
  const done = new Set()
  for (const { got, size, count, ...row } of sums.values()) {
    const parts = to(got)
    // Why left as they are with nobody to share with: the calls are still made, and fail where they were
    if (!parts.length) continue
    done.add(row.operation)
    shared.push(...parts.map((part) => ({ ...row, part, count: count / parts.length, bytes: Math.round(size / count) })))
  }
  return [...rows.filter((r) => !set.includes(r.part) || !done.has(r.operation)), ...shared]
}

// Why pooled and split again, not as the sample happened to fall: which server or shard a sample request met says
// little about the load. Servers one balancer rule spreads over take equal shares, and one whose copies are all gone
// takes none once the health check has seen it. Stores with the same file that both get the same call of an endpoint
// are a split by key (or a copy of each write): equal shares, also when one is down, since its keys go nowhere else.
function spread(design, state, endpoints) {
  if (!design.spreads.length && !design.twins.length) return endpoints
  const out = (name) => state.parts.get(name).groups.every((g) => !g.units && !g.dead)
  const split = (rows) => {
    const served = design.spreads.reduce((all, set) => share(all, set, () => set.filter((name) => !out(name))), rows)
    return design.twins.reduce((all, set) => share(all, set, (got) => (got.length > 1 ? got : [])), served)
  }
  return endpoints.map((e) => ({ ...e, calls: split(e.calls), after: split(e.after), path: split(e.path), hitCalls: split(e.hitCalls), ...(e.missCalls ? { missCalls: split(e.missCalls) } : {}) }))
}

// The queue readers of a design: [{ part, perSecond (messages arriving), calls (per message) }].
function consumersOf(costs, endpoints) {
  const arriving = new Map()
  for (const e of endpoints) {
    for (const row of e.after) {
      if (HANDLERS.has(row.kind)) arriving.set(row.part, (arriving.get(row.part) || 0) + e.rps * row.count)
    }
  }
  return [...arriving.keys()].sort().map((part) => ({
    part, perSecond: arriving.get(part),
    calls: (costs.consumers.find((c) => c.part === part) || { calls: [] }).calls,
  }))
}

module.exports = { endpointsAt, spread, consumersOf, ratioOf }
