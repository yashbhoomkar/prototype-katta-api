// The design at one moment (23 section 6): demand against capacity at every part, the share of requests that fail, and
// each endpoint's 99th percentile from the queue at each part plus the measured sequence of calls.
// Why one function for both: the steady load asks it once, the timeline asks it for every 100 ms.
'use strict'

const { stateAt } = require('./state')
const { endpointsAt, spread, consumersOf } = require('./demand')
const { waitP99 } = require('./latency')
const { SLEEP } = require('../meter/costs')
const { timeOf } = require('./models')

const poolKey = (part, pool) => `${part} ${pool}`

// Units of a part that serve `pool` now, and the share of its requests that reach nothing that can serve them.
function serving(part, state, pool) {
  // Why apart: a quorum answers all or nothing (a majority and a leader), and its rate is one cluster's whatever its members
  if (part.model.quorum) {
    const up = state.groups[0].primary && state.groups[0].units > part.perGroup / 2
    return { units: up ? 1 : 0, failed: up ? 0 : 1 }
  }
  let units = 0
  let failed = 0
  for (const group of state.groups) {
    // Why the primary alone takes writes: replicas are read-only (row 79)
    const serve = pool === 'write' && part.model.data ? (group.primary && group.units > 0 ? 1 : 0) : group.units
    units += serve
    const lost = !serve ? 1 : group.dead / (group.units + group.dead)
    failed += lost / state.groups.length
  }
  return { units, failed }
}

// Why a unit count of one for a managed kind: its rate is the whole service's limit, not a unit's (models.js). Why the
// part's own first: an outside service takes what its problem says, not the table's default (design.js)
// Why a share on top: one node of a search engine does only a part of each request (models.js searchNodes)
const rateOf = (part, pool) => (part.rate ?? part.model.rate[pool] ?? part.model.rate.all) * (part.share?.[pool] ?? 1)
// How much a slow part's rate shrinks: not at all for a published quota (models.js `quota`)
const slowRate = (part, state) => (part.model.quota ? 1 : state.parts.get(part.name).slow)
const capacityOf = (part, state, pool) => (serving(part, state.parts.get(part.name), pool).units * rateOf(part, pool)) / slowRate(part, state)

// Milliseconds one queue reader spends on one message: its own work plus the calls and the sleeps it waits for.
function messageMs(design, state, consumer) {
  const part = design.parts.get(consumer.part)
  return consumer.calls.reduce((ms, row) => {
    // Why the count is the milliseconds: a sleep is no call of a part (meter/costs.js SLEEP), and nothing slows it
    if (row.part === SLEEP) return ms + row.count
    const target = design.parts.get(row.part)
    return ms + row.count * timeOf(target.model, row.operation, 'typical') * state.parts.get(row.part).slow
    // Why divided: a function's start-up is paid once for the batch it is handed (meter/batches.js)
  }, (part.model.baseMs / (consumer.batch || 1)) * state.parts.get(part.name).slow)
}

// Messages a second the readers of one part can work through.
function consumerCapacity(design, state, consumer) {
  const part = design.parts.get(consumer.part)
  const ms = messageMs(design, state, consumer)
  // Why times the batch: the limit is of runs a second, and one run takes several messages
  if (part.model.slotsMax) return part.concurrency * Math.min(part.model.perSlot * (consumer.batch || 1), 1000 / ms)
  // Why the smaller: the messages a copy holds at once bound its waiting, its processor bounds its work
  const perCopy = Math.min((part.model.inFlight * 1000) / ms, part.model.cpuMsPerS / (part.model.cpuMs * state.parts.get(part.name).slow))
  return serving(part, state.parts.get(part.name), 'all').units * perCopy
}

// What arrives at each pool: `live` before the answer, `later` after it (queue readers and timers).
function demandAt(design, costs, endpoints) {
  const pools = new Map()
  const add = (name, pool, field, amount) => {
    const key = poolKey(name, pool)
    if (!pools.has(key)) pools.set(key, { part: name, pool, live: 0, later: 0 })
    pools.get(key)[field] += amount
  }
  const count = (row, field, perSecond) => {
    const part = design.parts.get(row.part)
    // Why left out: a queue reader's rate comes from its calls (consumerCapacity), not from a per-unit request rate
    if (!part || (part.model.consumer && field === 'later')) return
    // Why units on the pool only: a statement that changes many rows is still one call to carry
    add(row.part, part.model.pool(row.operation), field, perSecond * (row.units ?? 1))
    if (part.model.bytesPerS) add(row.part, 'bytes', field, perSecond * row.bytes)
  }
  for (const e of endpoints) {
    for (const row of e.calls) count(row, 'live', e.rps * row.count)
    for (const row of e.after) count(row, 'later', e.rps * row.count)
  }
  for (const row of costs.background) count(row, 'later', row.perSecond)
  return pools
}

// The extra load one much-read key puts on the unit that holds it, and on the row it changes (row 79).
function addHotKey(design, state, pools, endpoints, share) {
  // Why summed before anything is set: one request can send a part several kinds of call, and several endpoints read
  // the same key; each of them loads the same unit and the same row
  const hotPools = new Map()
  const hotRows = new Map()
  // pool -> the call that loads it most with the one key. Why kept: the message must name the item and the call
  const sources = new Map()
  const source = (key, endpoint, operation, load) => {
    if (!(sources.get(key)?.load >= load)) sources.set(key, { endpoint, part: key.split(' ')[0], operation, load })
  }
  const add = (map, key, entry, field, amount) => {
    if (!map.has(key)) map.set(key, { ...entry, own: 0, all: 0 })
    map.get(key)[field] += amount
  }
  for (const e of endpoints.filter((x) => x.read)) {
    // Why the hit path: a much-read key is in the cache, so it loads what a hit loads
    for (const row of e.hitCalls) {
      const part = design.parts.get(row.part)
      if (!part) continue
      const kind = part.model.pool(row.operation)
      const calls = share * e.rps * row.count
      const hot = calls * (row.units ?? 1)
      // Why the whole split's share on each member: one key lives on one of the stores it is split over, not a part of
      // it on each, and any of them may be that one. A call every store gets (a copied write) is not divided, so each
      // member already carries the whole of it.
      const split = (e.keyed || []).find((k) => k.operation === row.operation && k.members.includes(row.part))
      const holders = split ? split.members : [row.part]
      // Why the meter's count first: in a transaction one hold covers all its locks, however long it lasts. A statement
      // alone holds its row for its own commit
      const holds = row.holds ?? (part.model.rowWrite && part.model.rowWrite.test(row.operation) ? 1 : 0)
      const changes = calls * holds
      const heldMs = calls * (row.heldMs ?? (holds * 1000) / part.model.rowWrites)
      const long = row.heldMs === undefined ? 0 : changes
      add(hotPools, poolKey(row.part, kind), { part, kind }, 'own', hot)
      source(poolKey(row.part, kind), e.name, row.operation, hot)
      if (changes) source(poolKey(row.part, 'row'), e.name, row.operation, changes)
      for (const name of holders) {
        add(hotPools, poolKey(name, kind), { part: design.parts.get(name), kind }, 'all', hot)
        if (!changes) continue
        add(hotRows, name, { part: design.parts.get(name) }, 'all', changes)
        const held = hotRows.get(name)
        held.ms = (held.ms || 0) + heldMs
        held.long = (held.long || 0) + long
      }
    }
  }
  for (const [key, { part, kind, own, all }] of hotPools) {
    const pool = pools.get(key)
    // Why skipped: a store of a split that takes this kind of call only on a miss has no steady load to add to
    if (!pool) continue
    pool.from = sources.get(key)
    const partState = state.parts.get(part.name)
    if (part.model.keyRate) {
      pool.hot = { demand: all, capacity: part.model.keyRate[kind] / slowRate(part, state) }
    } else if (part.groups > 1 || all > own) {
      // Why the first group: one key lives in one shard, and which one changes nothing. Why the even load once: the
      // shard has its share of everything, and the rest of the hot key's calls on top
      // Why a search engine's copies on a write: each copy of the one shard indexes the document, at its share of a node's rate
      const units = kind === 'write' ? part.copies || 1 : partState.groups[0].units
      pool.hot = { demand: (pool.live + pool.later) / part.groups + all - own / part.groups, capacity: (units * rateOf(part, kind)) / slowRate(part, state) }
    }
  }
  for (const [name, { part, all, ms, long }] of hotRows) {
    // Why kept as it was without a transaction: a single UPDATE holds its row for one commit, the part's own number
    const rowWrites = long ? (all * 1000) / ms : part.model.rowWrites
    const row = { part: name, pool: 'row', live: all, later: 0, capacity: rowWrites / slowRate(part, state), failed: 0 }
    if (long) row.heldMs = ms / all
    row.from = sources.get(poolKey(name, 'row'))
    pools.set(poolKey(name, 'row'), row)
  }
}

// Why an error: every comparison with NaN is false, so a number that is not one would pass every limit
function finite(value, what) {
  if (!Number.isFinite(value)) throw new Error(`the engine got ${value} for ${what}`)
  return value
}

// Why Infinity only from here: nothing left to serve a demand is far past any limit
const busyOf = (demand, capacity) => (capacity > 0 ? demand / capacity : demand > 0 ? Infinity : 0)

// What the calls of a request that misses every cache take in ms, with its sleeps and no queue waits
function missMs(design, state, rows) {
  return rows.reduce((ms, row) => {
    if (row.part === SLEEP) return ms + row.count
    const part = design.parts.get(row.part)
    if (!part) return ms
    return ms + row.count * timeOf(part.model, row.operation, 'typical') * state.parts.get(row.part).slow
  }, 0)
}

// One endpoint's p99 in ms; `over` names the first part on its path that is past 100 %.
function p99Of(design, state, pools, e) {
  let sum = 0
  // Why the longest per spread set and kind of call: a request that meets one of the servers or stores of a set waits
  // there once. One that reads and then writes, or calls two of them, waits each time.
  const sets = [...(e.servers || []), ...design.twins]
  const meetsOne = (set, kind) => !(e.met || []).some((m) => set.filter((name) => m.calls.some(([p, operation]) => p === name && design.parts.get(p).model.pool(operation) === kind)).length > 1)
  const waits = new Map()
  let tail = 0
  let over = null
  const queued = new Set()
  for (const row of e.path) {
    // Why added as it is: a sleeping request waits and holds its thread, with no queue and no tail of its own
    if (row.part === SLEEP) sum += row.count
    const part = design.parts.get(row.part)
    if (!part) continue
    const kind = part.model.pool(row.operation)
    const slow = state.parts.get(row.part).slow
    const typical = timeOf(part.model, row.operation, 'typical') * slow
    sum += row.count * typical
    tail = Math.max(tail, timeOf(part.model, row.operation, 'p99') * slow - typical)
    const key = poolKey(row.part, kind)
    if (queued.has(key)) continue
    queued.add(key)
    const pool = pools.get(key)
    if (pool.busy > 1) over = over || row.part
    // Why no queue for a managed kind: the provider adds capacity behind it up to its limit
    if (part.model.regional) continue
    const servers = pool.capacity / (rateOf(part, kind) / slow)
    const set = sets.find((names) => names.includes(row.part))
    const queue = set && meetsOne(set, kind) ? `spread ${set[0]} ${kind}` : key
    waits.set(queue, Math.max(waits.get(queue) || 0, waitP99({ demand: pool.live + pool.later, servers, perServer: rateOf(part, kind) / slow })))
  }
  return { typical: sum, p99: [...waits.values()].reduce((a, b) => a + b, sum) + tail, over }
}

// { multiplier, keys?, events?, t?, replace?, hotShare? } -> { pools, endpoints, errorRate, consumers, state }
function evaluate(design, costs, goals, { multiplier = 1, keys, events = [], t = 0, replace = true, hotShare = 0 } = {}) {
  const state = stateAt(design, events, t, { replace })
  const caches = {}
  for (const c of costs.caches) {
    const part = design.parts.get(c.part)
    const s = state.parts.get(c.part)
    if (!part) continue
    caches[c.part] = { lost: s.groups.filter((g) => !g.units).length / s.groups.length, ...(s.flushedAt === null ? {} : { emptiedFor: t - s.flushedAt }) }
  }
  const endpoints = spread(design, state, endpointsAt(costs, goals, { multiplier, keys, caches }))
  const consumers = consumersOf(costs, endpoints).map((c) => ({ ...c, capacity: consumerCapacity(design, state, c), ms: messageMs(design, state, c) }))
  const pools = demandAt(design, costs, endpoints)
  for (const pool of pools.values()) {
    const part = design.parts.get(pool.part)
    const s = state.parts.get(pool.part)
    if (pool.pool === 'bytes') pool.capacity = serving(part, s, 'all').units * part.model.bytesPerS
    // Why only a function here: a worker is never called before an answer, and its pool is set from its messages below
    else if (part.model.consumer) pool.capacity = part.concurrency * (part.model.perSlot || 0)
    else pool.capacity = capacityOf(part, state, pool.pool)
    // Why nothing fails for a cache that lost units: its readers go to the store, which the hit ratio already shows
    pool.failed = part.model.optional || part.model.regional ? 0 : serving(part, s, pool.pool === 'bytes' ? 'all' : pool.pool).failed
  }
  for (const c of consumers) {
    pools.set(poolKey(c.part, 'all'), { part: c.part, pool: 'all', live: 0, later: c.perSecond, capacity: c.capacity, failed: 0 })
  }
  if (hotShare) addHotKey(design, state, pools, endpoints, hotShare)
  for (const pool of pools.values()) {
    pool.demand = finite(pool.live + pool.later, `the demand on ${pool.part}`)
    finite(pool.capacity, `the capacity of ${pool.part}`)
    if (pool.hot) finite(pool.hot.demand / pool.hot.capacity, `the busy share of ${pool.part}`)
    pool.busy = Math.max(busyOf(pool.demand, pool.capacity), pool.hot ? busyOf(pool.hot.demand, pool.hot.capacity) : 0)
    // Why only the live requests: they are served first (row 75), so later work never makes a request fail
    const reaching = pool.live * (1 - pool.failed)
    pool.drop = reaching > pool.capacity ? 1 - pool.capacity / reaching : 0
  }

  // Why the slots after the rest: a server holds a request while it waits, so slow calls fill its 80 places
  // Why without the queue waits: a full part is reported by itself, and counting its queue here too would name the
  // servers for a database's or their own processors' overload
  const slots = new Map()
  const out = endpoints.map((e) => {
    const timing = p99Of(design, state, pools, e)
    // Why from `calls`: they are the calls per request on average, so behind a CDN only the requests that get past it
    // hold a server. Why the miss time for a part off the p99 path: fewer than 1 request in 100 reaches it, and those
    // do a miss's whole work, not the CDN hit the p99 request is
    for (const row of e.calls) {
      const part = design.parts.get(row.part)
      if (!part || !part.model.slots) continue
      const ms = e.path.some((r) => r.part === row.part) ? timing.typical : missMs(design, state, e.missCalls || e.path)
      slots.set(row.part, (slots.get(row.part) || 0) + e.rps * row.count * (ms / 1000))
    }
    let ok = 1
    for (const row of e.calls) {
      const part = design.parts.get(row.part)
      if (!part) continue
      const pool = pools.get(poolKey(row.part, part.model.pool(row.operation)))
      ok *= (1 - (pool.failed + (1 - pool.failed) * pool.drop)) ** row.count
    }
    // Why all of them: a request that takes longer than the load balancer waits is answered with an error
    const error = timing.typical > design.balancerTimeoutS * 1000 ? 1 : 1 - ok
    return { name: e.name, rps: e.rps, error, p99: timing.p99, over: timing.over, hit: e.hit, cache: e.cache, calls: e.calls, after: e.after, missCalls: e.missCalls, hitCalls: e.hitCalls, read: e.read }
  })
  for (const [name, inFlight] of slots) {
    finite(inFlight, `the demand on ${name}`)
    const part = design.parts.get(name)
    const capacity = serving(part, state.parts.get(name), 'all').units * part.model.slots
    pools.set(poolKey(name, 'slots'), { part: name, pool: 'slots', live: inFlight, later: 0, demand: inFlight, capacity, busy: busyOf(inFlight, capacity), failed: 0, drop: inFlight > capacity ? 1 - capacity / inFlight : 0 })
  }
  for (const e of out) finite(e.error + e.p99, `the errors and latency of ${e.name}`)
  const total = out.reduce((sum, e) => sum + e.rps, 0)
  return {
    state,
    endpoints: out,
    consumers,
    errorRate: total ? out.reduce((sum, e) => sum + e.rps * e.error, 0) / total : 0,
    pools: [...pools.values()].sort((a, b) => (poolKey(a.part, a.pool) < poolKey(b.part, b.pool) ? -1 : 1)),
  }
}

// The fullest pool, or null. Why the first of equals: pools are sorted, so the same input names the same part.
const busiestPool = (pools) => pools.reduce((top, p) => (!top || p.busy > top.busy ? p : top), null)

module.exports = { evaluate, busiestPool }
