'use strict'
// Why this file exists: the engine needs, for each endpoint, "which part does what, how many times, per request" (22 section 3,
// DeclaredCosts), e.g. `link_cache.get x1; links_db.read x0.1; link_cache.set x0.1`. The counts come from the problem's hld.yaml
// by ROLE ("a cache get"); this module maps each role to the parts of the drawing that play it on the endpoint's path, shares a
// count between the parts that share a role, and applies the two conventions that reshape counts:
//   * a CDN answers `cdn_hit_ratio` of the requests that reach it; only the miss share goes on to the origin (21 section 13, row 24)
//   * a cache answers `cache_hit_ratio` of the lookups; a row that follows that ratio is 0 when the drawing has no cache,
//     so a drawing without a cache sends every lookup to the store (hld.yaml says "the miss share is then 1")
// Counts are per ENDPOINT request, and every row carries two: `count`, the calls (latency, loss and the "calls per request" lines
// read it), and `work`, what those calls spend of the part's limit (count x the request units of the item's size, engine/ops.js
// unitsFor). Demand on a part = the endpoint's rate x `work`, summed over endpoints (22 section 4). `work` equals `count` wherever
// no item size applies. It is worked out here, once per drawing, so no engine step repeats it.
const { deepFreeze } = require('../load/freeze')
const { hiddenValue, costRowsFor, HIT_RATIO_RE, HOT_SET, r12 } = require('../load/problemSpec')
const { splitsAtQueue, arrowsFrom } = require('../shape/graph')
const { placeWork } = require('../shape/placement')
const { OPTIONAL_ROLES } = require('../shape/optionalRoles')
const { unitsFor } = require('../engine/ops')

// Why added to every request: method, address, cookies and response headers cross the network too. ESTIMATE, a round 1 KB.
const HEADER_BYTES = 1000
// Why: a stream record with no size stated still takes room on its partition. ESTIMATE, the same round 1 KB.
const RECORD_BYTES = 1000

const largest = (rows) => rows.reduce((max, r) => Math.max(max, r.bytes ?? 0), 0)

// Why these two ops: they are how a problem reads a store, and a cache keeps what such a read returned
const STORE_READS = new Set(['read', 'query'])
// Why per side of the queue: a worker's cache keeps what the worker read, not what the answered request read
const keptBytes = (rows, later) => largest(rows.filter((r) => r.role !== 'cache' && r.role !== 'server' && STORE_READS.has(r.op) && Boolean(r.later) === later))

// Why one function: the size of one request or answer of an endpoint is asked by the network rows and by the item size rule
// (shape/itemsFit.js). `balancer_bytes` wins because it is the problem's own figure for the whole call; else the biggest item the
// request itself moves (later work is not in the answer). 0 when the problem states no size.
function answerBytes(spec, endpointKey) {
  const stated = spec.hld.balancerBytes.find((b) => b.endpoint === endpointKey)
  return stated ? stated.bytes : largest(costRowsFor(spec, endpointKey).filter((r) => !r.later))
}

// Why a function: the value of a row depends on the drawing. A fixed number is itself. A scaled row is times x the hidden
// number, or times x (1 - the number) when `complement`. If the number is a role's hit ratio and the drawing has no part of
// that role where it matters, the thing that would have absorbed requests is absent, so its ratio is 0. `fit` is the share of the
// hot set the cache parts can hold (1 when the problem names no hot set): the cache's hit ratio shrinks by it, here and only here,
// so both engines, the price and the report see the same ratio.
function rowValue(count, spec, roleIsPresent, fit = 1) {
  if (count.factor === null) return count.value
  const m = HIT_RATIO_RE.exec(count.factor)
  const raw = hiddenValue(spec, count.factor)
  const factor = m && !roleIsPresent(m[1]) ? 0 : m?.[1] === 'cache' ? raw * fit : raw
  return count.value * (count.complement ? 1 - factor : factor)
}

// Why the memory of the drawing handed in and not the units in rotation: the timeline loses a dead node's keys as warmth, so
// counting the lost memory here too would count it twice (it caps the refill instead, warmthCaps). A cache with no memory
// figure is not judged on size.
const memoryOf = (ids, byId) => ids.reduce((sum, id) => sum + (byId.get(id).role === 'cache' ? (byId.get(id).memoryGb ?? Infinity) : 0), 0)

// Why one place: the steady fit and the timeline's refill cap must agree on what a part holds after `lost` of its units are gone.
// Memory is spread evenly over the units; a part that lost none returns its own figure, so an untouched cache never rounds below 1.
function memoryLeft(part, lost) {
  if (lost <= 0) return part.memoryGb ?? Infinity
  return lost >= part.units ? 0 : ((part.memoryGb ?? Infinity) * (part.units - lost)) / part.units
}

// Why a copy of the drawing: losing a cache node loses its memory, so the fit must be worked out from what is left or a
// one-node-down test keeps the full hit ratio. Null when nothing changes, so the caller keeps the costs it already has.
function withoutLostMemory(spec, design, removed) {
  if (hiddenValue(spec, HOT_SET) === null) return null
  const hit = (p) => p.role === 'cache' && p.memoryGb !== undefined && removed[p.id] > 0
  if (!design.parts.some(hit)) return null
  return { ...design, parts: design.parts.map((p) => (hit(p) ? { ...p, memoryGb: memoryLeft(p, removed[p.id]) } : p)) }
}

// Why per serving part: the caches one server calls share the hot set between them, so their memory is judged together
function cachePools(byId, paths) {
  return paths
    .flatMap((p) => p.serving.map((s) => s.calls.map((c) => c.part).filter((id) => byId.get(id).role === 'cache')))
    .filter((ids) => ids.length > 0)
}

// Why: after nodes die a cache can only refill what still fits, or the timeline would recover to a hit ratio the steady
// engine says is impossible. Per cache id, the share of the full drawing's hit ratio its pool's memory left can still give
// (1 = no limit). `lost(id)` is the number of dead units of a part.
function warmthCaps(spec, design, paths, lost) {
  const caps = new Map()
  const hotSetGb = hiddenValue(spec, HOT_SET)
  if (hotSetGb === null) return caps
  const byId = new Map(design.parts.map((p) => [p.id, p]))
  const pools = cachePools(byId, paths)
  // Why alone: a cache no server's path lists (reached only against an arrow) still loses its own keys for good
  const pooled = new Set(pools.flat())
  for (const p of design.parts) if (p.role === 'cache' && !pooled.has(p.id)) pools.push([p.id])
  for (const ids of pools) {
    const full = Math.min(1, memoryOf(ids, byId) / hotSetGb)
    // Why skipped: a cache that never held anything has a hit ratio of 0 already, and 0 / 0 is not a cap
    if (full === 0) continue
    const left = Math.min(1, ids.reduce((sum, id) => sum + memoryLeft(byId.get(id), lost(id)), 0) / hotSetGb)
    for (const id of ids) caps.set(id, Math.min(caps.get(id) ?? 1, left / full))
  }
  return caps
}

// Why exported: the result must say WHY the hit ratio is low. The smallest cache any serving part calls, when it cannot hold the
// hot set; null when the problem names no hot set, the drawing has no cache (nothing to explain) or every cache is big enough.
function cacheShortfall(spec, design, paths) {
  const hotSetGb = hiddenValue(spec, HOT_SET)
  if (hotSetGb === null) return null
  const byId = new Map(design.parts.map((p) => [p.id, p]))
  let heldGb = Infinity
  for (const ids of cachePools(byId, paths)) heldGb = Math.min(heldGb, memoryOf(ids, byId))
  return heldGb < hotSetGb ? { heldGb: r12(heldGb), hotSetGb } : null
}

// Why one function per endpoint: costs are independent between endpoints, and the engine sums them later.
function costsForEndpoint(spec, ep, path, idx) {
  const { byId } = idx
  const rows = costRowsFor(spec, ep.key)
  const missing = []
  const skipped = []

  // 1. How much of the endpoint's traffic arrives at each part on the path. Walk the path's parts in order (sources first)
  //    and push each part's share along its weighted edges. A CDN passes on only its miss share, and only for an endpoint
  //    whose rows say the CDN can answer it (a CDN row): a create passes straight through.
  const cdnHit = hiddenValue(spec, 'cdn_hit_ratio')
  const endpointUsesCdn = rows.some((r) => r.role === 'cdn')
  const arrive = new Map()
  const callerShare = path.callers.length === 0 ? 0 : 1 / path.callers.length
  const onPath = new Set(path.nodes.map((n) => n.part))
  for (const c of path.callers) {
    const live = c.clients.filter((id) => onPath.has(id))
    for (const id of live) arrive.set(id, (arrive.get(id) ?? 0) + callerShare / live.length)
  }
  const edgesFrom = new Map()
  for (const e of path.edges) {
    if (!edgesFrom.has(e.from)) edgesFrom.set(e.from, [])
    edgesFrom.get(e.from).push(e)
  }
  for (const node of path.nodes) {
    const here = arrive.get(node.part) ?? 0
    const part = byId.get(node.part)
    // the share this part passes on
    const passes = part.role === 'cdn' && endpointUsesCdn && cdnHit !== null ? here * (1 - cdnHit) : here
    for (const e of edgesFrom.get(node.part) ?? []) arrive.set(e.to, (arrive.get(e.to) ?? 0) + passes * e.weight)
  }

  // 2. Which parts play which role. `server` is the serving parts themselves; `cdn` is the CDN parts on the path; for every other
  //    row placement.js says which parts a serving part uses for it, and whether that is before or after the answer.
  const servingNodes = path.serving
  const cdnParts = path.nodes.filter((n) => byId.get(n.part).role === 'cdn').map((n) => n.part)
  const work = new Map(servingNodes.map((s) => [s.part, placeWork(spec, ep.key, idx, s.part, s.calls.map((c) => c.part), onPath)]))
  const poolFor = (servingId, later) => work.get(servingId)[later ? 'after' : 'now']
  const rolePresentFor = (servingId, later) => (role) => {
    if (role === 'cdn') return cdnParts.length > 0
    if (role === 'server') return true
    return poolFor(servingId, later).some((id) => byId.get(id).role === role)
  }
  // Why from the same pool: the cache that matters to a row is the one its own side of the queue calls
  const hotSetGb = hiddenValue(spec, HOT_SET)
  const fitFor = (servingId, later) => (hotSetGb === null ? 1 : Math.min(1, memoryOf(poolFor(servingId, later), byId) / hotSetGb))
  // for a row about the path as a whole (a CDN row), "present" means anywhere on it
  const anywhere = (role) => (role === 'cdn' ? cdnParts.length > 0 : servingNodes.some((s) => rolePresentFor(s.part)(role)))

  // 3. Turn each row into counts on parts. Contributions are added per (part, op), in the order first seen.
  const total = new Map()
  // Why the size is applied per contribution and not to the sum: two rows of one (part, op) may move items of different sizes
  // Why `later` is part of the key: one database may be written by the server now and by a worker later, and only the first
  // is in the request's time and errors
  const bump = (part, op, source, value, note, bytes, later = false, reads = false, volume = false) => {
    if (value === 0) return
    const { role, capKind } = byId.get(part)
    const size = value * unitsFor(capKind, op, bytes)
    // Why the largest is kept: two rows share a (part, op), and the part must take the bigger item (shape/itemsFit.js)
    const item = volume ? 0 : (bytes ?? 0)
    const key = `${part}\u0000${op}${later ? '\u0000later' : ''}`
    const prev = total.get(key)
    if (prev) {
      prev.count += value
      prev.work += size
      prev.item = Math.max(prev.item, item)
    } else total.set(key, { part, role, op, source, count: value, work: size, note, later, reads, volume, item })
  }

  // Why once: the balancer and the server both carry this request and answer
  const wire = answerBytes(spec, ep.key) + HEADER_BYTES
  // Why both sides at once: every cache row of the endpoint asks for one of these two sizes
  const kept = { now: keptBytes(rows, false), later: keptBytes(rows, true) }

  // the serving part's requests that reach a store are shared over the parts it uses for the row by their units
  // Why `cached`: the size of the value a cache get or set moves, a second limit of a cache node; 0 for every other row
  const spread = (s, p, cached = 0) => {
    const share = (arrive.get(s.part) ?? 0) * rowValue(p.count, spec, rolePresentFor(s.part, p.later), fitFor(s.part, p.later))
    const units = p.ids.reduce((sum, id) => sum + byId.get(id).units, 0)
    for (const id of p.ids) {
      const calls = (share * byId.get(id).units) / units
      bump(id, p.op, 'declared', calls, p.note, p.bytes, p.later, p.reads)
      // Why the same calls and op side: the bytes then follow the hit ratio and a hot key exactly as the gets and sets do.
      // No per-command overhead: the protocol adds tens of bytes, too little to change a verdict
      if (cached > 0) bump(id, 'bytes', 'path', calls, null, cached, p.later, false, true)
      // Why the row's own size and not the answer's: a partition stores the record, not the request around it
      if (byId.get(id).capKind === 'event_stream') bump(id, `${p.op}_bytes`, 'path', calls, null, p.bytes ?? RECORD_BYTES, p.later, false, true)
    }
  }
  for (const row of rows) {
    const { role, op, count, note, bytes, later } = row
    if (role === 'cdn') {
      if (cdnParts.length === 0) {
        skipped.push({ role, op, reason: 'no_part_of_role' })
        continue
      }
      // each CDN part counts the requests that arrive at it
      for (const id of cdnParts) bump(id, op, 'declared', rowValue(count, spec, anywhere) * (arrive.get(id) ?? 0), note, bytes)
    } else if (role === 'server') {
      if (servingNodes.length === 0) {
        missing.push({ role, op, reason: 'no_serving_part' })
        continue
      }
      for (const s of servingNodes) bump(s.part, op, 'declared', rowValue(count, spec, rolePresentFor(s.part)) * (arrive.get(s.part) ?? 0), note, bytes)
    } else {
      let found = false
      // Why not `delete`: it names a key and moves no value. The row's own size wins over the store read's
      const cached = role === 'cache' && op !== 'delete' ? (bytes ?? kept[later ? 'later' : 'now']) : 0
      // Why per serving part: each server uses what IT reaches, so one with a database and one with only an object store both count
      for (const s of servingNodes) {
        const p = work.get(s.part).placed.get(row)
        if (p) spread(s, p, cached)
        found ||= p !== undefined
      }
      // Why the second test: a row no serving part needs (nothing to hand on) is not a row that is missing
      const wanted = servingNodes.length === 0 || servingNodes.some((s) => work.get(s.part).lacking.has(row))
      if (!found && wanted) (OPTIONAL_ROLES.has(role) ? skipped : missing).push({ role, op, reason: servingNodes.length === 0 ? 'no_serving_part' : 'no_part_of_role', ...(later && { later: true }) })
    }
  }
  for (const s of servingNodes) for (const p of work.get(s.part).extras) spread(s, p)

  // 4. A part that only forwards (load balancer, gateway, DNS, WAF, a CDN with no row of its own) still sees the traffic.
  //    The engine needs that load too (22 section 4: "lb: 20,200 a second"), so it is a row, marked as coming from the path.
  const declaredCdn = new Set([...total.values()].filter((r) => r.role === 'cdn').map((r) => r.part))
  for (const node of path.nodes) {
    if (node.as !== 'front' || declaredCdn.has(node.part)) continue
    bump(node.part, 'forward', 'path', arrive.get(node.part) ?? 0, null, null)
    // Why a row of its own and `volume`: the bytes fill a second limit of the balancer, but they are not a second call
    if (byId.get(node.part).capKind === 'load_balancer') bump(node.part, 'bytes', 'path', arrive.get(node.part) ?? 0, null, wire, false, false, true)
  }

  // 5. The bytes on the wire: a second limit of a server, which takes each request and sends each answer. The load balancer's
  //    row is in step 4 and a cache's beside its gets and sets (step 3); a CDN's bandwidth is not judged (engine/ops.js).
  for (const { part } of servingNodes) if (byId.get(part).capKind === 'server') bump(part, 'bytes', 'path', arrive.get(part) ?? 0, null, wire, false, false, true)

  // A worker moves what it works on: the later work's items once the answer has gone, the request's own while a server waits.
  // Why the most calls of its rows: they are steps of one message, not more messages. Why `reads` false: in the timeline the
  // bytes follow the messages the worker takes and are not messages themselves.
  const laterWire = largest(rows.filter((r) => r.later)) + HEADER_BYTES
  const messages = new Map()
  for (const r of total.values()) {
    if (byId.get(r.part).capKind !== 'worker') continue
    const key = `${r.part}\u0000${r.later}`
    if (r.count > (messages.get(key)?.count ?? 0)) messages.set(key, r)
  }
  for (const r of messages.values()) bump(r.part, 'bytes', 'path', r.count, null, r.later ? laterWire : wire, r.later, false, true)

  // Why here: who waits on what is a fact of the drawing, so it is settled once with the costs and no engine step repeats it.
  // `share`: the part of the endpoint's requests this one takes; `level`: rows are split only between servers side by side
  const holders = []
  for (const s of servingNodes) {
    const { now, answered } = work.get(s.part)
    const share = r12(arrive.get(s.part) ?? 0)
    holders.push({ part: s.part, share, level: 'serving', waits: [s.part, ...now, ...(answered?.readers ?? [])] })
    const units = (answered?.readers ?? []).reduce((sum, id) => sum + byId.get(id).units, 0)
    for (const id of answered?.readers ?? []) holders.push({ part: id, share: r12((share * byId.get(id).units) / units), level: 'reader', waits: [id, ...answered.waits] })
  }

  // Why per side: a cache read is soft only if a miss has a store to go to in every server that reads; a cache that alone
  // holds the data is waited for (engine/held.js SOFT_WAIT_MS)
  const softSide = (later) => rows.some((row) => row.role !== 'cache' && !row.later === !later && row.count.complement && row.count.factor === 'cache_hit_ratio' && servingNodes.every((s) => work.get(s.part).placed.has(row)))
  const soft = { now: softSide(false), later: softSide(true) }
  const isSoftRead = (r) => r.role === 'cache' && r.op === 'get' && !r.volume && soft[r.later ? 'later' : 'now']

  const out = [...total.values()].map((r) => ({ part: r.part, role: r.role, op: r.op, source: r.source, count: r12(r.count), work: r12(r.work), note: r.note ?? null, ...(r.later && { later: true }), ...(r.reads && { reads: true }), ...(r.volume && { volume: true }), ...(r.item > 0 && { item: r.item }), ...(isSoftRead(r) && { softRead: true }) }))
  // the share of the endpoint's requests that reach a server at all (1 without a CDN; the CDN's miss share with one)
  const originShare = r12(servingNodes.reduce((sum, s) => sum + (arrive.get(s.part) ?? 0), 0))
  return { endpoint: ep.key, rows: out, originShare, missing, skipped, holders }
}

// Why: DeclaredCosts for every endpoint, in the problem's order. `paths` is the output of route/computePaths for the same spec
// and design. Pure: the same inputs always give a deep-equal result.
function computeCosts(spec, design, paths) {
  // Why `out` only when there is a queue to split at: it is what turns the split at the queues on
  const idx = { byId: new Map(design.parts.map((p) => [p.id, p])), design, out: splitsAtQueue(spec, design) ? arrowsFrom(design) : null }
  const pathByKey = new Map(paths.map((p) => [p.endpoint, p]))
  return deepFreeze(spec.endpoints.map((ep) => costsForEndpoint(spec, ep, pathByKey.get(ep.key), idx)))
}

// Why an accessor: callers hold an array and want one endpoint's costs by its key
function costsFor(costs, endpointKey) {
  return costs.find((c) => c.endpoint === endpointKey) ?? null
}

module.exports = { answerBytes, computeCosts, costsFor, cacheShortfall, withoutLostMemory, warmthCaps, OPTIONAL_ROLES, rowValue }
