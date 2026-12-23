'use strict'
// Requirement rule `atomic_write` (22 section 6.2). Why: two requests that arrive together must produce one winner (a taken
// alias, a rider given to one order). That needs ONE place that decides for each key, and what it decided must be kept. Which
// kind of place is the design's choice: a store with conditional writes; a stream that gives each key to one reader in order,
// with the answer sent back; a queue in front of a store that can itself decide; or a cache's atomic set-if-absent in front of
// a store that keeps the result.
const { servingSplit, endpointsFor, hasReader, keepsOf, STORE_ROLES, REDELIVERING_KINDS } = require('./graph')

// Why this closed list: these stores document a conditional or transactional write (SQL transactions, DynamoDB condition
// expressions, document-database transactions, Cassandra lightweight transactions), and object stores document a create-only
// write (S3 If-None-Match, Cloud Storage ifGenerationMatch=0, Azure Blob If-None-Match; 21 section 13, row 74). Each decides
// and keeps in one place.
const ATOMIC_KINDS = new Set(['sql_database', 'key_value_store', 'document_store', 'wide_column_store', 'object_storage'])

// Why a function: a place that decides but does not keep (a cache can be emptied, a queue forgets what it has handed out) counts
// only when the request's work also ends in something that keeps it, or the winner is forgotten and can be won again
// Why a plain queue is not enough on its own: its readers compete, so two messages for one key can be handled side by side and
// only a store behind it that can decide picks one winner. A stream is read in order for each key.
function decides(design, direct, all) {
  if (direct.some((c) => ATOMIC_KINDS.has(c.capKind))) return true
  const stored = all.some((c) => STORE_ROLES.has(c.role) || c.capKind === 'event_stream')
  const storeDecides = all.some((c) => ATOMIC_KINDS.has(c.capKind))
  return direct.some((c) => {
    if (c.role === 'cache') return stored
    return REDELIVERING_KINDS.has(c.capKind) && hasReader(design, c) && (c.capKind === 'event_stream' || storeDecides)
  })
}

module.exports = {
  id: 'atomic_write',
  title: 'A write is decided atomically',
  why: 'Two requests that arrive together must give one winner: one place decides for each key, and what it decided is kept.',
  requirement: true,
  // Why this default: the verdict a failing row gets when the row does not say (`on_fail`)
  defaultOnFail: 'design_error',
  severity: 'error',
  check(design, spec, derived, params) {
    const findings = []
    // Why: a result kept only behind a queue that can drop the message may never be kept
    const keeps = keepsOf(design)
    for (const ep of endpointsFor(spec, params)) {
      // Why `direct`: something a worker does after the answer is too late to tell the caller who won
      for (const { part, direct, all } of servingSplit(design, spec, derived.paths, ep.key, keeps)) {
        if (!decides(design, direct, all)) {
          findings.push({ code: 'no_atomic_store', endpoint: ep.key, part: part.id, message: `${ep.key}: two requests that arrive together at ${part.name} can both win, because no one place decides for a key and keeps what it decided.` })
        }
      }
    }
    return findings
  },
}
