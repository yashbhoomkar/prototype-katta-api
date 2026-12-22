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
  return costs.endpoints.map((e) => {
    const rps = goals.peakRps * load.multiplier * e.share
    const out = { name: e.endpoint, rps, read: goals.reads.has(e.endpoint), hit: null, calls: e.calls, after: e.after, path: e.calls, hitCalls: e.calls, cache: null }
    if (!e.cache) return out
    const { part, hit, miss } = e.cache
    const ratio = e.cache.hitRatio === 0 ? 0 : ratios[part]
    return {
      ...out, cache: part, hit: ratio,
      calls: mix(hit.calls, miss.calls, ratio),
      after: mix(hit.after, miss.after, ratio),
      path: 1 - ratio >= P99_SHARE ? miss.calls : hit.calls,
      missCalls: miss.calls,
      hitCalls: hit.calls,
    }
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
  return [...arriving.keys()].sort().map((part) => ({
    part, perSecond: arriving.get(part),
    calls: (costs.consumers.find((c) => c.part === part) || { calls: [] }).calls,
  }))
}

module.exports = { endpointsAt, consumersOf, ratioOf }
