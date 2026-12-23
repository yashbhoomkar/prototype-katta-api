'use strict'
// Requirement rule `atomic_write` (22 section 6.2). Why: two requests that arrive together must produce one winner (a taken
// alias, a rider given to one order). That needs ONE place that decides for each key, and what it decided must be kept. Which
// kind of place is the design's choice: a store with conditional writes; a queue or stream whose key is read in order by one
// reader, with the answer sent back; or a cache's atomic set-if-absent in front of a store that keeps the result.
const { servingSplit, endpointsFor, hasReader, STORE_ROLES, REDELIVERING_KINDS } = require('./graph')

// Why this closed list: these stores document a conditional or transactional write (SQL transactions, DynamoDB condition
// expressions, document-database transactions, Cassandra lightweight transactions), and object stores document a create-only
// write (S3 If-None-Match, Cloud Storage ifGenerationMatch=0, Azure Blob If-None-Match; 21 section 13, row 74). Each decides
// and keeps in one place.
const ATOMIC_KINDS = new Set(['sql_database', 'key_value_store', 'document_store', 'wide_column_store', 'object_storage'])

// Why a function: a place that decides but does not keep (a cache can be emptied, a queue forgets what it has handed out) counts
// only when the request's work also ends in something that keeps it, or the winner is forgotten and can be won again
function decides(design, direct, all) {
  if (direct.some((c) => ATOMIC_KINDS.has(c.capKind))) return true
  const inOrder = (c) => c.role === 'cache' || (REDELIVERING_KINDS.has(c.capKind) && hasReader(design, c))
  return direct.some(inOrder) && all.some((c) => STORE_ROLES.has(c.role) || c.capKind === 'event_stream')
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
    for (const ep of endpointsFor(spec, params)) {
      // Why `direct`: something a worker does after the answer is too late to tell the caller who won
      for (const { part, direct, all } of servingSplit(design, spec, derived.paths, ep.key)) {
        if (!decides(design, direct, all)) {
          findings.push({ code: 'no_atomic_store', endpoint: ep.key, part: part.id, message: `${ep.key}: two requests that arrive together at ${part.name} can both win, because no one place decides for a key and keeps what it decided.` })
        }
      }
    }
    return findings
  },
}
