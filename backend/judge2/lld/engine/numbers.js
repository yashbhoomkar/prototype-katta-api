// The numbers of capacity.yaml, the LLD judge's own table, as the engine asks for them (23 section 6).
// Why its own file: one place reads the table, so a mistyped name fails here and never becomes a silent zero capacity.
'use strict'

const fs = require('fs')
const path = require('path')
const YAML = require('yaml')

// Why read at load, once: the table is part of the judge's code, and every sub-test of every design reads it
const KINDS = YAML.parse(fs.readFileSync(path.join(__dirname, '..', 'capacity.yaml'), 'utf8')).kinds

// Why these groups: a number's name is unique within its kind, so the caller need not know which group holds it
// Why cost_model too: it holds what one row costs the processor, which prices a statement that changes many rows
const GROUPS = ['throughput', 'latency', 'concurrency', 'limits', 'cost_model']

// The value of one leaf. Why throws: a part with no number would look infinitely large or infinitely small.
function num(kind, key) {
  for (const group of GROUPS) {
    const leaf = KINDS[kind] && KINDS[kind][group] && KINDS[kind][group][key]
    if (leaf) return leaf.value
  }
  // Why the unit's size too: a CPU time per row becomes a share of one unit only when its cores are known
  const size = KINDS[kind] && KINDS[kind].unit && KINDS[kind].unit.size && KINDS[kind].unit.size[key]
  if (size) return size.value
  throw new Error(`capacity.yaml: kinds.${kind} has no number ${key}`)
}

module.exports = { num }
