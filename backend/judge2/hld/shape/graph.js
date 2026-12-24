'use strict'
// Why this file exists: the shape rules ask the same few questions of a drawing ("which parts does this endpoint's server call?",
// "does this queue have a reader?"). Answering them in one place keeps each rule file about its own rule, and keeps the answers
// the same for every rule. It reads the DesignGraph and Paths only; it runs no engine and knows no verdict.
const { pathFor } = require('../route')
const { hasLaterWork, costRowsFor } = require('../load/problemSpec')

// Why a closed table here: these are the canvas kinds that count as a queue, topic or stream for H-G04 (a thing that holds
// messages until somebody reads them); the capacity file's `role` says the same, so the roles are the single source.
const QUEUE_ROLES = new Set(['queue', 'topic', 'stream'])
// Why these: the row roles that mean "read the message and do the work" in a problem's costs (hld.yaml `worker`, `function`, `pipeline`),
// and the parts that read on their own when they are wired to a store or a queue
const READER_ROLES = new Set(['worker', 'function', 'pipeline'])
// Why the server too: any part that runs code may take messages off a queue; a design whose servers consume their own queue
// meets the same requirements as one with a separate fleet, and the judge judges requirements only
const CODE_ROLES = new Set(['worker', 'function', 'server', 'pipeline'])
// Why these two: a part that keeps a record until somebody changes it, so work written there can be picked up again later
const STORE_ROLES = new Set(['db', 'object_store'])
// Why only these two: a queue hands a message out again when it is not deleted in time (visibility timeout), and an event stream
// lets a consumer read again from its last position. A plain pub/sub topic pushes once and forgets. Shared by the two rules that
// ask whether a message can be lost.
const REDELIVERING_KINDS = new Set(['queue', 'event_stream'])

// Why a function: every requirement rule asks "what do this endpoint's serving parts call?"; an endpoint nobody serves answers
// with an empty list, because H-G02 already reports that and a second complaint would only add noise.
// Returns [{ part, calls: [part objects] }] in the order of the path.
function servingWithCalls(design, paths, endpointKey) {
  const byId = new Map(design.parts.map((p) => [p.id, p]))
  const path = pathFor(paths, endpointKey)
  if (path === null) return []
  return path.serving.map((s) => ({ part: byId.get(s.part), calls: s.calls.map((c) => byId.get(c.part)) }))
}

// Why: the endpoints a requirement rule applies to. A row names one endpoint ("POST /links"); a rule row without one applies to
// every endpoint of the problem, so "no message is lost" cannot be dodged by adding an endpoint.
function endpointsFor(spec, params) {
  return params?.endpoint ? spec.endpoints.filter((e) => e.key === params.endpoint) : spec.endpoints
}

// Why its own answer: an arrow from a code part INTO a queue usually means "writes to it". It means "reads from it" for a worker
// (never a producer in this model) and for a server that serves no endpoint and that no request reaches. A server with no
// Serves list that a serving part calls is an internal service working on a request, so what it points at, it writes to.
// Why cached per drawing: every rule asks this, and the walk over the arrows is the same each time.
const pollersCache = new WeakMap()
function pollersOf(design) {
  let pollers = pollersCache.get(design)
  if (pollers) return pollers
  const out = arrowsFrom(design)
  const called = new Set(design.parts.filter((p) => p.serves?.length > 0).map((p) => p.id))
  // a Set grows while it is walked, so this reaches everything forward of the serving parts, each part once
  for (const id of called) for (const next of out.get(id)) called.add(next)
  pollers = new Set(design.parts.filter((p) => p.role === 'worker' || p.role === 'pipeline' || (p.role === 'server' && !called.has(p.id))).map((p) => p.id))
  pollersCache.set(design, pollers)
  return pollers
}

// Why both directions: the canvas does not say which way the reader drew a queue's arrow. A part that runs code and that the
// queue points to reads it; so does a part that only reads and points at the queue (`pollersOf`).
// A function pointing at a queue is NOT counted, because functions also write to queues.
// Why the ids and not only yes or no: queues read by the same part hold the same work (durableAsync.js)
function readersOf(design, queue) {
  const byId = new Map(design.parts.map((p) => [p.id, p]))
  const pollers = pollersOf(design)
  return design.arrows.flatMap((a) => {
    if (a.from === queue.id) return CODE_ROLES.has(byId.get(a.to).role) ? [a.to] : []
    return a.to === queue.id && pollers.has(a.from) ? [a.from] : []
  })
}
const hasReader = (design, queue) => readersOf(design, queue).length > 0

// Why one predicate: every rule that asks whether something behind a queue can be relied on must stop at the same queues, the
// ones that drop a message before it is handled
function keepsOf(design) {
  const kindOf = new Map(design.parts.map((p) => [p.id, p.capKind]))
  return (id) => REDELIVERING_KINDS.has(kindOf.get(id))
}

// Why one answer for costs, H-G03 and the unused-part warning: for a problem with later work, what a serving part calls splits in
// two. `direct` is what the request itself reaches: its calls without ever stepping from a queue to its reader. `readers` are the
// parts that do work after the answer: whatever reads those queues (either arrow direction, as hasReader) or, when no queue is
// read, the workers and functions that look at a store the server writes to (`pickers`, only with `pickUp`); `behind` is
// everything the readers reach; `read` are the queues they read (receiving and deleting are calls on them too). `calls` is the
// path's list for this serving part, `out` is id -> arrow targets and `pathParts` the request path itself, which nothing behind a
// queue calls again. `crosses(queueId)` says whether that queue's readers count at all (only if the queue cannot lose the message).
function splitAtQueues(design, byId, out, serving, calls, pathParts, { crosses = () => true, pickUp = false } = {}) {
  const roleOf = (id) => byId.get(id).role
  const callable = (id) => !pathParts.has(id) && byId.get(id).route !== 'source'
  // Why a walk and not a filter of `calls`: a part is direct when ANY route reaches it without crossing a queue's reader
  const walk = (starts, next, skipEdge, seen) => {
    const stack = [...starts]
    while (stack.length > 0) {
      const u = stack.pop()
      for (const v of next(u)) {
        if (seen.has(v) || !callable(v) || skipEdge(u, v)) continue
        seen.add(v)
        stack.push(v)
      }
    }
    return seen
  }
  const delivers = (u, v) => QUEUE_ROLES.has(roleOf(u)) && CODE_ROLES.has(roleOf(v))
  // Why a store can hand work to a worker or function too: a change feed (database to function) runs after the write, not in it
  const feeds = (u, v) => pickUp && STORE_ROLES.has(roleOf(u)) && READER_ROLES.has(roleOf(v))
  const reached = walk([serving], (u) => out.get(u), (u, v) => delivers(u, v) || feeds(u, v), new Set())
  const direct = calls.filter((id) => reached.has(id))
  const read = new Set()
  const queueReaders = new Set()
  // queue -> the parts whose arrow points at it to read, for queues further on than the first
  const pollers = new Map()
  // parts that a queue drives: they are never taken to look at a store on their own
  const fed = new Set()
  const polling = pollersOf(design)
  for (const a of design.arrows) {
    if (delivers(a.from, a.to)) {
      fed.add(a.to)
      if (reached.has(a.from) && crosses(a.from)) {
        read.add(a.from)
        queueReaders.add(a.to)
      }
    } else if (QUEUE_ROLES.has(roleOf(a.to)) && polling.has(a.from)) {
      fed.add(a.from)
      if (!pollers.has(a.to)) pollers.set(a.to, [])
      pollers.get(a.to).push(a.from)
      if (reached.has(a.to) && crosses(a.to)) {
        read.add(a.to)
        queueReaders.add(a.from)
      }
    }
  }
  // Why the arrow may point either way: a worker that asks a table for new rows and a table that tells a function of them are
  // the same design. `picked` are the stores that are looked at, so costs and rules know where the waiting work sits.
  const pickers = new Set()
  const picked = new Set()
  if (pickUp) {
    const directSet = new Set(direct)
    for (const a of design.arrows) {
      for (const [w, store] of [[a.from, a.to], [a.to, a.from]]) {
        if (READER_ROLES.has(roleOf(w)) && STORE_ROLES.has(roleOf(store)) && directSet.has(store) && !reached.has(w) && !fed.has(w) && !pathParts.has(w)) {
          pickers.add(w)
          picked.add(store)
        }
      }
    }
  }
  // Why queue readers win over pickers: with a queue in the drawing it is the queue that drives the work
  const readers = queueReaders.size > 0 ? queueReaders : pickers
  // Why the pollers are followed too: a second queue must be read the same whichever way its reader's arrow was drawn
  const onward = (u) => (pollers.has(u) && crosses(u) ? [...out.get(u), ...pollers.get(u)] : out.get(u))
  const behind = walk(readers, onward, (u, v) => readers.has(v) || read.has(v) || (delivers(u, v) && !crosses(u)), new Set())
  return { direct, readers: [...readers], behind: [...behind], read: [...read], queued: queueReaders.size > 0, pickers: [...pickers], picked: [...picked] }
}

// Why here: splitAtQueues needs the arrows by their source, built once per drawing by whoever asks for several serving parts
function arrowsFrom(design) {
  const out = new Map(design.parts.map((p) => [p.id, []]))
  for (const a of design.arrows) out.get(a.from).push(a.to)
  return out
}

// Why here: two rules ask it. A zone-less part is a regional service with copies in every zone (21 section 13 row 24); parts
// drawn in zones survive a lost one only when copies sit in two of them.
const survivesZoneLoss = (parts) => parts.some((p) => p.placement === 'regional') || new Set(parts.map((p) => p.zone)).size >= 2

// Why for the requirement rules: the path's calls only follow arrows forwards, so a worker drawn pointing at its queue was
// invisible to them. Per serving part: `direct` is what the request itself reaches, `all` adds what the readers reach, `split`
// is the whole answer. A drawing with no queue, for a problem with no later work, has no split, so both are the path's own calls.
function servingSplit(design, spec, paths, endpointKey, crosses) {
  const served = servingWithCalls(design, paths, endpointKey)
  if (served.length === 0 || !splitsAtQueue(spec, design)) return served.map(({ part, calls }) => ({ part, direct: calls, all: calls, split: null }))
  const byId = new Map(design.parts.map((p) => [p.id, p]))
  const out = arrowsFrom(design)
  const pathParts = new Set(pathFor(paths, endpointKey).nodes.map((n) => n.part))
  const pickUp = costRowsFor(spec, endpointKey).some((r) => r.later)
  return served.map(({ part, calls }) => {
    const split = splitAtQueues(design, byId, out, part.id, calls.map((c) => c.id), pathParts, { crosses, pickUp })
    const all = new Set([...split.direct, ...split.readers, ...split.behind, ...split.read])
    return { part, direct: split.direct.map((id) => byId.get(id)), all: [...all].map((id) => byId.get(id)), split }
  })
}

// Why a drawing's own queue turns the split on too, and not only a problem with later work: server -> queue -> worker -> database
// writes the row after the queue, so the request only has it if the server waits for the worker's answer (placement.js)
const splitsAtQueue = (spec, design) => hasLaterWork(spec) || design.parts.some((p) => QUEUE_ROLES.has(p.role))

module.exports = { survivesZoneLoss, splitsAtQueue, servingWithCalls, servingSplit, endpointsFor, hasReader, readersOf, keepsOf, splitAtQueues, arrowsFrom, QUEUE_ROLES, READER_ROLES, CODE_ROLES, STORE_ROLES, REDELIVERING_KINDS }
