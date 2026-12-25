// TestKind `hot_key` (L-G15): one key takes `share` of the reads, so one cache node, one shard or one row carries it
// alone (row 79).
'use strict'

const { generate, run } = require('../retest')
const { evaluate, busiestPool } = require('../../engine/steady')
const { percent, overload } = require('../../engine/explain')
const { operationOf } = require('../../meter/costs')

// The table, collection or key of the hot call and the reader's lines that make it, from the sample's own traces.
// Why from the traces: a key-value or cache read has no query whose line the costs keep
function named(from, traces) {
  if (!from) return ''
  const hops = traces.flatMap((t) => t.hops).filter((h) => h.part === from.part && operationOf(h) === from.operation)
  const items = [...new Set(hops.map((h) => h.detail?.table || h.detail?.collection).filter(Boolean))]
  const at = [...new Set(hops.map((h) => h.detail?.meter?.at).filter(Boolean).map(([file, line]) => `${file} line ${line}`))]
  return ` The one key is read by ${from.endpoint}: ${from.operation}${items.length ? ` of ${items.join(', ')}` : ''} on ${from.part}${at.length ? ` (${at.slice(0, 3).join(', ')})` : ''}.`
}

module.exports = {
  id: 'hot_key',
  paramsSchema: { type: 'object' },
  generate: (ctx) => generate(ctx),
  run: run(({ design, costs, goals, params, traces }) => {
    const result = evaluate(design, costs, goals, { multiplier: params.multiplier, hotShare: params.share })
    const top = busiestPool(result.pools)
    return top && top.busy > 1 ? `With one key taking ${percent(params.share)} of the reads, ${overload(design, costs, result, top)}${named(top.from, traces)}` : null
  }),
}
