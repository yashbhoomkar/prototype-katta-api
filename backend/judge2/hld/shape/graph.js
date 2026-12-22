'use strict'
// Why this file exists: the shape rules ask the same few questions of a drawing ("which parts does this endpoint's server call?",
// "does this queue have a reader?"). Answering them in one place keeps each rule file about its own rule, and keeps the answers
// the same for every rule. It reads the DesignGraph and Paths only; it runs no engine and knows no verdict.
const { pathFor } = require('../route')
const { hasLaterWork } = require('../load/problemSpec')

// Why a closed table here: these are the canvas kinds that count as a queue, topic or stream for H-G04 (a thing that holds
// messages until somebody reads them); the capacity file's `role` says the same, so the roles are the single source.
const QUEUE_ROLES = new Set(['queue', 'topic', 'stream'])
// Why these two: a part whose job is to read messages (a worker, or a function that a message triggers)
const READER_ROLES = new Set(['worker', 'function'])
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

// Why both directions: the canvas does not say which way the reader drew a queue's arrow. A worker or function that the queue
// points to reads it; so does a worker that points at the queue (a worker only ever reads: it is not a producer in this model).
// A function pointing at a queue is NOT counted, because functions also write to queues.
function hasReader(design, queue) {
  const byId = new Map(design.parts.map((p) => [p.id, p]))
  return design.arrows.some((a) => {
    if (a.from === queue.id) return READER_ROLES.has(byId.get(a.to).role)
    if (a.to === queue.id) return byId.get(a.from).role === 'worker'
    return false
  })
}

// Why one answer for costs, H-G03 and the unused-part warning: for a problem with later work, what a serving part calls splits in
// two. `direct` is what the request itself reaches: its calls without ever stepping from a queue to its reader. `readers` are the
// workers and functions that read those queues (either arrow direction, as hasReader); `behind` is everything the readers reach;
// `read` are the queues they read (receiving and deleting are calls on them too). `calls` is the path's list for this serving
// part, `out` is id -> arrow targets and `pathParts` the request path itself, which nothing behind a queue calls again.
// `crosses(queueId)` says whether that queue's readers count at all (durable_write: only if the queue cannot lose the message).
function splitAtQueues(design, byId, out, serving, calls, pathParts, crosses = () => true) {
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
  const delivers = (u, v) => QUEUE_ROLES.has(roleOf(u)) && READER_ROLES.has(roleOf(v))
  const reached = walk([serving], (u) => out.get(u), delivers, new Set())
  const direct = calls.filter((id) => reached.has(id))
  const read = new Set()
  const readers = new Set()
  // queue -> the workers whose arrow points at it, for queues further on than the first
  const pollers = new Map()
  for (const a of design.arrows) {
    if (delivers(a.from, a.to)) {
      if (reached.has(a.from) && crosses(a.from)) {
        read.add(a.from)
        readers.add(a.to)
      }
    } else if (QUEUE_ROLES.has(roleOf(a.to)) && roleOf(a.from) === 'worker') {
      if (!pollers.has(a.to)) pollers.set(a.to, [])
      pollers.get(a.to).push(a.from)
      if (reached.has(a.to) && crosses(a.to)) {
        read.add(a.to)
        readers.add(a.from)
      }
    }
  }
  // Why the pollers are followed too: a second queue must be read the same whichever way its reader's arrow was drawn
  const onward = (u) => (pollers.has(u) && crosses(u) ? [...out.get(u), ...pollers.get(u)] : out.get(u))
  const behind = walk(readers, onward, (u, v) => readers.has(v) || read.has(v) || (delivers(u, v) && !crosses(u)), new Set())
  return { direct, readers: [...readers], behind: [...behind], read: [...read] }
}

// Why here: splitAtQueues needs the arrows by their source, built once per drawing by whoever asks for several serving parts
function arrowsFrom(design) {
  const out = new Map(design.parts.map((p) => [p.id, []]))
  for (const a of design.arrows) out.get(a.from).push(a.to)
  return out
}

// Why for the requirement rules: the path's calls only follow arrows forwards, so a worker drawn pointing at its queue was
// invisible to them. Per serving part: `direct` is what the request itself reaches, `all` adds what the readers reach. A problem
// with no later work has no split, so both are the path's own calls and its results do not move.
function servingSplit(design, spec, paths, endpointKey, crosses) {
  const served = servingWithCalls(design, paths, endpointKey)
  if (served.length === 0 || !splitsAtQueue(spec, design)) return served.map(({ part, calls }) => ({ part, direct: calls, all: calls }))
  const byId = new Map(design.parts.map((p) => [p.id, p]))
  const out = arrowsFrom(design)
  const pathParts = new Set(pathFor(paths, endpointKey).nodes.map((n) => n.part))
  return served.map(({ part, calls }) => {
    const split = splitAtQueues(design, byId, out, part.id, calls.map((c) => c.id), pathParts, crosses)
    const all = new Set([...split.direct, ...split.readers, ...split.behind, ...split.read])
    return { part, direct: split.direct.map((id) => byId.get(id)), all: [...all].map((id) => byId.get(id)) }
  })
}

// Why a drawing's own queue turns the split on too, and not only a problem with later work: server -> queue -> worker -> database answers before
// the write happens, so a problem that needs the write IN the request (a seat, a message) must not count that database as reached.
const splitsAtQueue = (spec, design) => hasLaterWork(spec) || design.parts.some((p) => QUEUE_ROLES.has(p.role))

module.exports = { splitsAtQueue, servingWithCalls, servingSplit, endpointsFor, hasReader, splitAtQueues, arrowsFrom, QUEUE_ROLES, READER_ROLES, REDELIVERING_KINDS }
