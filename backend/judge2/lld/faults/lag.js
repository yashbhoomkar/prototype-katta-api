// Fault `lag` (L-G17): from now on a read that may be old answers with the data of a moment ago. Each part knows how far
// behind from capacity.yaml (old_read_ms) and which of its reads may be old (runtime/katta/parts/lag.py).
'use strict'

// Why only these kinds: theirs are the parts that have reads which may be old. A normal read of the documents
// (`docs()` on MongoDB) goes to the primary, so it is never old. Wide-column (ONE + ONE) and SQL (a replica) are
// later steps
const KINDS = Object.freeze(['key-value-store', 'document-database'])

module.exports = {
  id: 'lag',
  applyToWorld: (world) => world.parts.filter((p) => KINDS.includes(p.kind)).map((p) => ({ part: p.name, action: 'lag' })),
}
