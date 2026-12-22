// TestKind `headroom` (L-G15): the design must take at least `min` x the peak before its first part is full.
'use strict'

const { generate, run } = require('../retest')
const { evaluate, busiestPool } = require('../../engine/steady')
const { fmt, overload } = require('../../engine/explain')

module.exports = {
  id: 'headroom',
  paramsSchema: { type: 'object' },
  generate: (ctx) => generate(ctx),
  run: run(({ design, costs, goals, params }) => {
    const result = evaluate(design, costs, goals, { multiplier: params.min })
    const top = busiestPool(result.pools)
    if (!top || top.busy <= 1) return null
    // Why by division: demand grows with the load, so the first full part is at min / busy
    return `The design breaks at about ${fmt(params.min / top.busy)} x the peak; it must take ${params.min} x. At ${params.min} x: ${overload(design, costs, result, top)}`
  }),
}
