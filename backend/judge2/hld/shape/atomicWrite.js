'use strict'
// Requirement rule `atomic_write` (22 section 6.2: "assigning a rider needs a store with atomic conditional writes"). Why: two
// requests that arrive together must produce one winner (a taken alias, a rider given to one order). That needs a store that can
// write "only if the value is still what I read", or "only if the key is free"; a cache alone cannot promise it.
const { servingSplit, endpointsFor } = require('./graph')

// Why this closed list: these stores document a conditional or transactional write (SQL transactions, DynamoDB condition
// expressions, document-database transactions, Cassandra lightweight transactions), and object stores document a create-only
// write (S3 If-None-Match, Cloud Storage ifGenerationMatch=0, Azure Blob If-None-Match; 21 section 13, row 74). A cache has an
// atomic SET NX but loses its data, so on its own it cannot be the place that decides a winner (22 section 6.2).
const ATOMIC_KINDS = new Set(['sql_database', 'key_value_store', 'document_store', 'wide_column_store', 'object_storage'])

module.exports = {
  id: 'atomic_write',
  title: 'A write is decided atomically',
  why: 'Two requests that arrive together must give one winner, which needs a store with atomic conditional writes on the path; a cache alone cannot.',
  requirement: true,
  // Why this default: the verdict a failing row gets when the row does not say (`on_fail`)
  defaultOnFail: 'design_error',
  severity: 'error',
  check(design, spec, derived, params) {
    const findings = []
    for (const ep of endpointsFor(spec, params)) {
      // Why `direct`: a worker's conditional write comes after the answer, too late to tell the caller who won
      for (const { part, direct } of servingSplit(design, spec, derived.paths, ep.key)) {
        if (!direct.some((c) => ATOMIC_KINDS.has(c.capKind))) {
          findings.push({ code: 'no_atomic_store', endpoint: ep.key, part: part.id, message: `${ep.key}: ${part.name} reaches no store with atomic conditional writes (SQL, a key-value, document or wide-column store, or an object store).` })
        }
      }
    }
    return findings
  },
}
