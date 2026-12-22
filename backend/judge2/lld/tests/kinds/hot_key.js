// TestKind `hot_key` (L-G15): one key takes `share` of the reads, so one cache node, one shard or one row carries it
// alone (row 79).
'use strict'

const { generate, run } = require('../retest')
const { evaluate, busiestPool } = require('../../engine/steady')
const { percent, overload } = require('../../engine/explain')

module.exports = {
  id: 'hot_key',
  paramsSchema: { type: 'object' },
  generate: (ctx) => generate(ctx),
  run: run(({ design, costs, goals, params }) => {
    const result = evaluate(design, costs, goals, { multiplier: params.multiplier, hotShare: params.share })
    const top = busiestPool(result.pools)
    return top && top.busy > 1 ? `With one key taking ${percent(params.share)} of the reads, ${overload(design, costs, result, top)}` : null
  }),
}
