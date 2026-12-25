// Fault `fail_next` (23-LLD-JUDGE-PLAN.md section 9, Fault): the next call to each store of the design is refused once,
// as when the store cannot be reached (L-G08). `params.on: false` disarms what was not used.
// Why only applyToWorld: the engine's half (applyToEngine) arrives with the engine in L10.
'use strict'

// Why these kinds: they keep the service's data; caches are L-G09's and queues are not stores (21 section 4)
const STORE_KINDS = Object.freeze(['sql-database', 'key-value-store', 'document-database', 'wide-column-database', 'object-storage', 'search-engine', 'file-storage', 'graph-database', 'time-series-database', 'vector-database', 'identity', 'data-warehouse', 'coordination-service'])

module.exports = {
  id: 'fail_next',
  STORE_KINDS,
  // world: { parts: [{ name, kind }] } of the design under test; returns World.perform actions.
  // Why every store: the test does not know which store a reader's request calls first
  applyToWorld: (world, params) => world.parts
    // Why `part`: the sweep fails one call of one part (kinds/fault_sweep.js), so only that part is armed
    .filter((p) => (params.part ? p.name === params.part : STORE_KINDS.includes(p.kind)))
    .map((p) => ({ part: p.name, action: 'fail_next', args: { on: params.on !== false, ...(params.skip ? { skip: params.skip } : {}), ...(params.mode ? { mode: params.mode } : {}) } })),
}
