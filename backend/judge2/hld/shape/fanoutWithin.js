'use strict'
// Requirement rule `fanout_within` (22 section 6.2: "every viewer gets a new score within 2 s"). Why it works out a time and does
// not ask for a part: a change reaches viewers either by being pushed to them (a real-time gateway holds their connections; a
// topic or stream fans a message out) or because their apps ask again. Asking again meets the requirement when the gap between
// two asks, the write and the read together fit in the time allowed.
const { servingSplit, endpointsFor, STORE_ROLES } = require('./graph')

// Why these three: a real-time gateway holds the viewers' open connections, a pub/sub topic or an event stream fans a message out
const PUSH_KINDS = new Set(['realtime_gateway', 'pubsub', 'event_stream'])
// Why 3 s: apps that ask again usually do so every few seconds; asking much more often would multiply the reads beyond the
// traffic the problem states, which is what the parts are sized and tested for. An estimate, owner to confirm.
const POLL_GAP_S = 3
// Why these roles: the places a change can be written to and read back from
const HELD_ROLES = new Set([...STORE_ROLES, 'cache'])

// Why a function: the reads that show what this endpoint writes. An endpoint that is itself a read is its own answer
function readsOf(design, spec, derived, ep) {
  if (ep.method === 'GET') return [ep]
  const holds = (e) => new Set(servingSplit(design, spec, derived.paths, e.key).flatMap((s) => s.all.filter((c) => HELD_ROLES.has(c.role)).map((c) => c.id)))
  const written = holds(ep)
  return spec.endpoints.filter((e) => e.method === 'GET' && [...holds(e)].some((id) => written.has(id)))
}

// Why the engine's own p99s at the peak: the same figures the speed test shows. Null when nothing can show the change.
function pollSeconds(design, spec, derived, ep) {
  const reads = readsOf(design, spec, derived, ep)
  if (reads.length === 0) return null
  const p99 = new Map((derived.steady?.().endpoints ?? []).map((e) => [e.key, e.p99Ms / 1000]))
  const write = ep.method === 'GET' ? 0 : (p99.get(ep.key) ?? 0)
  return write + POLL_GAP_S + Math.max(...reads.map((r) => p99.get(r.key) ?? 0))
}

module.exports = {
  id: 'fanout_within',
  title: 'Viewers get the news in time',
  why: 'A change must reach every viewer within the time allowed, whether it is pushed or their apps ask again.',
  requirement: true,
  // Why this default: the verdict a failing row gets when the row does not say (`on_fail`)
  defaultOnFail: 'design_error',
  severity: 'error',
  check(design, spec, derived, params) {
    const findings = []
    const within = params?.seconds
    for (const ep of endpointsFor(spec, params)) {
      // Why `all`: a worker may do the pushing, whichever way its arrow to the queue was drawn
      for (const { part, all } of servingSplit(design, spec, derived.paths, ep.key)) {
        if (all.some((c) => PUSH_KINDS.has(c.capKind))) continue
        const seconds = pollSeconds(design, spec, derived, ep)
        if (seconds !== null && (within === undefined || seconds <= within)) continue
        const limit = within === undefined ? '' : ` within ${within} s`
        const how = seconds === null ? 'no read shows them the change' : `an app that asks again every ${POLL_GAP_S} s sees the change only after about ${Math.ceil(seconds)} s`
        findings.push({ code: 'no_push_path', endpoint: ep.key, part: part.id, message: `${ep.key}: viewers do not get a change${limit}: nothing behind ${part.name} pushes it, and ${how}.` })
      }
    }
    return findings
  },
}
