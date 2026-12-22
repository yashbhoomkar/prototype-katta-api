'use strict'
// Requirement rule `fanout_within` (22 section 6.2: "every viewer gets a new score within 2 s, which needs a push or fan-out path").
// Why a simple rule: the engine has no delivery-time model yet, so this checks only that a push path exists (a real-time gateway,
// a topic or a stream on the way); `seconds` is carried for the message and for the day a model exists. A reader who polls from the
// servers has no such part, and polling every viewer within 2 s is the very thing the rule exists to rule out.
const { servingSplit, endpointsFor } = require('./graph')

// Why these three: a real-time gateway holds the viewers' open connections, a pub/sub topic or an event stream fans a message out
const PUSH_KINDS = new Set(['realtime_gateway', 'pubsub', 'event_stream'])

module.exports = {
  id: 'fanout_within',
  title: 'Viewers are pushed the news',
  why: 'Getting a new result to every viewer within seconds needs a push or fan-out path, not polling.',
  requirement: true,
  // Why this default: the verdict a failing row gets when the row does not say (`on_fail`)
  defaultOnFail: 'design_error',
  severity: 'error',
  check(design, spec, derived, params) {
    const findings = []
    for (const ep of endpointsFor(spec, params)) {
      // Why `all`: a worker may do the pushing, whichever way its arrow to the queue was drawn
      for (const { part, all } of servingSplit(design, spec, derived.paths, ep.key)) {
        if (!all.some((c) => PUSH_KINDS.has(c.capKind))) {
          const within = params?.seconds ? ` within ${params.seconds} s` : ''
          findings.push({ code: 'no_push_path', endpoint: ep.key, part: part.id, message: `${ep.key}: ${part.name} reaches no real-time gateway, topic or stream, so viewers cannot be told${within}.` })
        }
      }
    }
    return findings
  },
}
