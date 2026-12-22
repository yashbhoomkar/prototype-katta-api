'use strict'
// Requirement rule `durable_write` (22 section 6.2: "a created link survives the loss of any one zone"). Why a shape rule and not
// an engine run: whether a write survives a zone is a fact about where its store sits, which the drawing states; simulating a
// failure would only rediscover it more slowly and less clearly.
// A durable store is a database or an object store. It survives the loss of a zone when it is regional (zone null: the provider
// keeps copies in every zone, 21 section 13 row 24) or when the drawing holds copies of it in at least two zones.
const { servingSplit, endpointsFor, REDELIVERING_KINDS } = require('./graph')

const DURABLE_ROLES = new Set(['db', 'object_store'])

// Why a function: the same question is asked of each serving part separately, because a write that one server sends to a safe
// store and another sends to an unsafe one is still lost half the time.
function survivesZoneLoss(stores) {
  if (stores.some((s) => s.placement === 'regional')) return true
  return new Set(stores.map((s) => s.zone)).size >= 2
}

module.exports = {
  id: 'durable_write',
  title: 'A write survives the loss of a zone',
  why: 'A write that must never be lost has to reach a durable store with a copy in another zone, or one lost zone loses data.',
  requirement: true,
  // Why this default: the verdict a failing row gets when the row does not say (`on_fail`)
  defaultOnFail: 'not_fault_tolerant',
  severity: 'error',
  check(design, spec, derived, params) {
    const findings = []
    // Why: a store behind a reader only counts if the message cannot be lost before the reader has stored it
    const kindOf = new Map(design.parts.map((p) => [p.id, p.capKind]))
    const keeps = (id) => REDELIVERING_KINDS.has(kindOf.get(id))
    for (const ep of endpointsFor(spec, params)) {
      for (const { part, all } of servingSplit(design, spec, derived.paths, ep.key, keeps)) {
        const stores = all.filter((c) => DURABLE_ROLES.has(c.role))
        if (stores.length === 0) {
          findings.push({ code: 'no_durable_store', endpoint: ep.key, part: part.id, message: `${ep.key}: ${part.name} reaches no durable store, so a write is lost when a part dies.` })
        } else if (!survivesZoneLoss(stores)) {
          const where = [...new Set(stores.map((s) => s.zone))].join(', ')
          findings.push({ code: 'single_zone_store', endpoint: ep.key, part: part.id, parts: stores.map((s) => s.id), message: `${ep.key}: ${part.name} keeps its writes only in ${where}, so losing that zone loses them. Use a regional store or add a copy in another zone.` })
        }
      }
    }
    return findings
  },
}
