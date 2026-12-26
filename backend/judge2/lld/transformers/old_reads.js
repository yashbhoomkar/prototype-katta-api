// L-G17 (S33 F1): each visible test again, with reads that may be old from the first step. A problem that promises that
// a write is seen by the next read (`own_writes: true` in its lld.yaml) fails on it; any other one only gets a note.
'use strict'

const { isRead, isSend, sourceSteps, faultStep, withSteps } = require('./common')

// Why these kinds: without such a store there is nothing that could answer old. SQL is not here yet: its reads from a
// replica are a step of their own
const KINDS = Object.freeze(['key-value-store', 'document-database', 'wide-column-database'])

// How each store is asked for the newest data, in the words of a note. Why only the stores with old reads here
const HOW = Object.freeze({
  'key-value-store': 'DynamoDB reads the newest item with ConsistentRead=True (a read of a secondary index cannot)',
  'document-database': 'Cosmos DB reads the newest with consistency: Strong in the part\'s .yaml file (at session level a server copy sees only its own writes for sure)',
})

// The note of a run that failed: what was seen and how to ask for the newest. `failure` is tests/run.js's; `parts` the design's.
function noteOf(failure, parts) {
  const at = failure.step == null ? '' : `step ${failure.step + 1}: `
  const where = failure.source ? `${failure.source}, ${at}` : at
  const how = [...new Set(parts.map((p) => HOW[p.kind]).filter(Boolean))]
  return `With reads that may be old, ${where}${failure.reason}. A normal read of this database may be old for a moment after a write.${how.length ? ` ${how.join('. ')}.` : ''}`
}

module.exports = {
  id: 'old_reads',
  needs: Object.freeze({ kinds: KINDS, what: 'key-value, document or wide-column database' }),
  // Why only after a write: with nothing written, old and new data are the same
  appliesTo: (test) => test.steps.some((s, i) => isSend(s) && test.steps.slice(0, i).some((w) => isSend(w) && !isRead(w))),
  transform: (test) => withSteps(test, [faultStep('lag'), ...sourceSteps(test)]),
  noteOf,
}
