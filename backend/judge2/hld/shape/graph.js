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

module.exports = { servingWithCalls, endpointsFor, hasReader, QUEUE_ROLES, READER_ROLES }
