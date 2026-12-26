// The numbers of capacity.yaml, the LLD judge's own table, as the engine asks for them (23 section 6).
// Why its own file: one place reads the table, so a mistyped name fails here and never becomes a silent zero capacity.
'use strict'

// Why from services.js: it reads the table at load, once, to check the services' numbers against it
const { KINDS } = require('./services')

// Why these groups: a number's name is unique within its kind, so the caller need not know which group holds it
// Why cost_model too: it holds what one row costs the processor, which prices a statement that changes many rows
const GROUPS = ['throughput', 'latency', 'concurrency', 'limits', 'cost_model']

// The value of one leaf. Why throws: a part with no number would look infinitely large or infinitely small.
function read(table, kind, key) {
  for (const group of GROUPS) {
    const leaf = table && table[group] && table[group][key]
    if (leaf) return leaf.value
  }
  // Why the unit's size too: a CPU time per row becomes a share of one unit only when its cores are known
  const size = table && table.unit && table.unit.size && table.unit.size[key]
  if (size) return size.value
  throw new Error(`capacity.yaml: kinds.${kind} has no number ${key}`)
}

const num = (kind, key) => read(KINDS[kind], kind, key)
// `num` for one service (services.js): its own numbers, and the kind's for the rest
const numOfService = (service) => (kind, key) => read(kind === service.kind ? service.table : KINDS[kind], kind, key)

module.exports = { num, numOfService }
