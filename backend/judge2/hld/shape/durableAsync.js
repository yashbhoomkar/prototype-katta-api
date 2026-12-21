'use strict'
// Requirement rule `durable_async` (22 section 6.2: "an accepted message is never lost when a worker dies, which needs a queue
// with redelivery on its path"). Why: work that is accepted now and done later must sit in something that hands it out again when
// the worker that took it dies. A part that only forwards in memory (a topic with no redelivery, a cache) loses it.
const { servingWithCalls, endpointsFor, hasReader } = require('./graph')

// Why only these two: a queue hands a message out again when it is not deleted in time (visibility timeout), and an event stream
// lets a consumer read again from its last position. A plain pub/sub topic pushes once and forgets.
const REDELIVERING_KINDS = new Set(['queue', 'event_stream'])

module.exports = {
  id: 'durable_async',
  title: 'Accepted work is not lost',
  why: 'Work accepted now and done later must sit in a queue or stream with redelivery, or a dead worker loses it.',
  requirement: true,
  // Why this default: the verdict a failing row gets when the row does not say (`on_fail`)
  defaultOnFail: 'not_fault_tolerant',
  severity: 'error',
  check(design, spec, derived, params) {
    const findings = []
    for (const ep of endpointsFor(spec, params)) {
      for (const { part, calls } of servingWithCalls(design, derived.paths, ep.key)) {
        const queues = calls.filter((c) => REDELIVERING_KINDS.has(c.capKind))
        if (queues.length === 0) {
          findings.push({ code: 'no_redelivery', endpoint: ep.key, part: part.id, message: `${ep.key}: ${part.id} reaches no queue or stream that hands work out again, so accepted work is lost when a worker dies.` })
        } else if (!queues.some((q) => hasReader(design, q))) {
          // a queue nobody reads keeps the message, but it is never done: H-G04 reports the part, this says what it costs the endpoint
          findings.push({ code: 'queue_not_read', endpoint: ep.key, part: part.id, message: `${ep.key}: the queue behind ${part.id} has no reader, so accepted work is never done.` })
        }
      }
    }
    return findings
  },
}
