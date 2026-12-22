'use strict'
// Why this file exists: the shape rules ask the same few questions of a drawing ("which parts does this endpoint's server call?",
// "does this queue have a reader?"). Answering them in one place keeps each rule file about its own rule, and keeps the answers
// the same for every rule. It reads the DesignGraph and Paths only; it runs no engine and knows no verdict.
const { pathFor } = require('../route')

// Why a closed table here: these are the canvas kinds that count as a queue, topic or stream for H-G04 (a thing that holds
// messages until somebody reads them); the capacity file's `role` says the same, so the roles are the single source.
const QUEUE_ROLES = new Set(['queue', 'topic', 'stream'])
// Why these two: a part whose job is to read messages (a worker, or a function that a message triggers)
const READER_ROLES = new Set(['worker', 'function'])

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
function splitAtQueues(design, byId, out, serving, calls, pathParts) {
  const roleOf = (id) => byId.get(id).role
  const callable = (id) => !pathParts.has(id) && byId.get(id).route !== 'source'
  // Why a walk and not a filter of `calls`: a part is direct when ANY route reaches it without crossing a queue's reader
  const walk = (starts, skipEdge, seen) => {
    const stack = [...starts]
    while (stack.length > 0) {
      const u = stack.pop()
      for (const v of out.get(u)) {
        if (seen.has(v) || !callable(v) || skipEdge(u, v)) continue
        seen.add(v)
        stack.push(v)
      }
    }
    return seen
  }
  const reached = walk([serving], (u, v) => QUEUE_ROLES.has(roleOf(u)) && READER_ROLES.has(roleOf(v)), new Set())
  const direct = calls.filter((id) => reached.has(id))
  const read = new Set()
  const readers = new Set()
  for (const a of design.arrows) {
    if (reached.has(a.from) && QUEUE_ROLES.has(roleOf(a.from)) && READER_ROLES.has(roleOf(a.to))) {
      read.add(a.from)
      readers.add(a.to)
    } else if (reached.has(a.to) && QUEUE_ROLES.has(roleOf(a.to)) && roleOf(a.from) === 'worker') {
      read.add(a.to)
      readers.add(a.from)
    }
  }
  const behind = walk(readers, (u, v) => readers.has(v) || read.has(v), new Set())
  return { direct, readers: [...readers], behind: [...behind], read: [...read] }
}

// Why here: splitAtQueues needs the arrows by their source, built once per drawing by whoever asks for several serving parts
function arrowsFrom(design) {
  const out = new Map(design.parts.map((p) => [p.id, []]))
  for (const a of design.arrows) out.get(a.from).push(a.to)
  return out
}

module.exports = { servingWithCalls, endpointsFor, hasReader, splitAtQueues, arrowsFrom, QUEUE_ROLES, READER_ROLES }
