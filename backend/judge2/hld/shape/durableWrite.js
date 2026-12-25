'use strict'
// Requirement rule `durable_write` (22 section 6.2: "a created link survives the loss of any one zone"). Why a shape rule and not
// an engine run: whether a write survives a zone is a fact about where it is kept, which the drawing states; simulating a
// failure would only rediscover it more slowly and less clearly.
// What keeps a write: a database or an object store; or, when the drawing keeps it in neither, an event stream, which keeps its
// messages and is then the record itself. A stream in front of a database is only the way there: it holds messages for a few days,
// not for good. What keeps the write survives the loss of a zone when it is regional (zone null: the provider keeps copies in every zone, 21 section 13 row 24)
// or when the drawing holds copies of it in at least two zones.
const { servingSplit, endpointsFor, survivesZoneLoss, STORE_ROLES, keepsOf } = require('./graph')

// Why a function: what counts as the place that keeps a write, in one place
function keepers(parts) {
  const stores = parts.filter((c) => STORE_ROLES.has(c.role))
  return stores.length > 0 ? stores : parts.filter((c) => c.capKind === 'event_stream')
}

module.exports = {
  id: 'durable_write',
  title: 'A write survives the loss of a zone',
  why: 'A write that must never be lost has to be kept somewhere that has a copy in another zone, or one lost zone loses data.',
  requirement: true,
  // Why: with no zone drawn, finding nothing wrong does not show that a lost zone was survived (tests/kinds/ruleKind.js)
  aboutZones: true,
  // Why this default: the verdict a failing row gets when the row does not say (`on_fail`)
  defaultOnFail: 'not_fault_tolerant',
  severity: 'error',
  check(design, spec, derived, params) {
    const findings = []
    // Why: a store behind a reader only counts if the message cannot be lost before the reader has stored it
    const keeps = keepsOf(design)
    for (const ep of endpointsFor(spec, params)) {
      // Why each serving part: a write one server keeps safely and another does not is still lost half the time
      for (const { part, all } of servingSplit(design, spec, derived.paths, ep.key, keeps)) {
        const stores = keepers(all)
        if (stores.length === 0) {
          findings.push({ code: 'no_durable_store', endpoint: ep.key, part: part.id, message: `${ep.key}: what ${part.name} accepts is not kept anywhere that survives a lost part, so an accepted write can be lost.` })
        } else if (!survivesZoneLoss(stores)) {
          const where = [...new Set(stores.map((s) => s.zone))].join(', ')
          findings.push({ code: 'single_zone_store', endpoint: ep.key, part: part.id, parts: stores.map((s) => s.id), message: `${ep.key}: ${part.name} keeps its writes only in ${where}, so losing that zone loses them.` })
        }
      }
    }
    return findings
  },
}
