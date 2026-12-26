// L-G17 (S33 F1): each visible test again, with reads that may be old from the first step. A problem that promises that
// a write is seen by the next read (`own_writes: true` in its lld.yaml) fails on it; any other one only gets a note.
'use strict'

const { isRead, isSend, sourceSteps, faultStep, withSteps } = require('./common')

// Why these kinds: without such a store there is nothing that could answer old. SQL is not here yet: its reads from a
// replica are a step of their own
const KINDS = Object.freeze(['key-value-store', 'document-database', 'wide-column-database'])

// How each store is asked for the newest data, in the words of a note
const HOW = Object.freeze({
  dynamo: 'DynamoDB reads the newest item with ConsistentRead=True (a read of a secondary index cannot)',
  cosmos: 'Cosmos DB reads the newest with consistency: Strong in the part\'s .yaml file (at session level a server copy sees only its own writes for sure)',
  mongo: 'MongoDB reads the newest from the primary (the default read preference)',
  cassandra: 'Cassandra reads the newest when the write and the read both use ConsistencyLevel.QUORUM (or the read states no level)',
})

// Which of them a part is, or null for a store that is never old. Why `cosmosCalls`: a document part drawn without its
// cloud service is Cosmos DB when the code reads it with Cosmos DB's library (hop operations `az.`)
function wayOf(part, cosmosCalls) {
  const service = part.component || ''
  if (part.kind === 'key-value-store') return service.startsWith('azure.') || service.startsWith('gcp.') ? null : 'dynamo'
  if (part.kind === 'wide-column-database') return 'cassandra'
  if (part.kind !== 'document-database' || service.startsWith('gcp.')) return null
  return service.startsWith('azure.') || cosmosCalls.has(part.name) ? 'cosmos' : 'mongo'
}

// The note of a run that failed: what was seen and how to ask for the newest. `failure` is tests/run.js's; `parts` the design's.
function noteOf(failure, parts) {
  const at = failure.step == null ? '' : `step ${failure.step + 1}: `
  const where = failure.source ? `${failure.source}, ${at}` : at
  const cosmosCalls = new Set((failure.trace?.hops || []).filter((h) => h.operation?.startsWith('az.')).map((h) => h.part))
  const how = [...new Set(parts.map((p) => wayOf(p, cosmosCalls)).filter(Boolean))].map((way) => HOW[way])
  return `With reads that may be old, ${where}${failure.reason}. This read of the database may be old for a moment after a write.${how.length ? ` ${how.join('. ')}.` : ''}`
}

module.exports = {
  id: 'old_reads',
  needs: Object.freeze({ kinds: KINDS, what: 'key-value, document or wide-column database' }),
  // Why only after a write: with nothing written, old and new data are the same
  appliesTo: (test) => test.steps.some((s, i) => isSend(s) && test.steps.slice(0, i).some((w) => isSend(w) && !isRead(w))),
  transform: (test) => withSteps(test, [faultStep('lag'), ...sourceSteps(test)]),
  noteOf,
}
