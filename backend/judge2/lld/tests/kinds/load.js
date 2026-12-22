// TestKind `load` (L-G15 peak, speed targets, rush hour): the design under `multiplier` x the peak, checked for the
// things `checks` names: busy (no part over 100 %, so nothing fails) and p99 (every endpoint within its target).
'use strict'

const { generate, run } = require('../retest')
const { evaluate, busiestPool } = require('../../engine/steady')
const { overload, tooSlow } = require('../../engine/explain')

// Why the fullest first: it is the part to fix first, and the next run shows the next one
function busyProblem({ design, costs, result }) {
  const top = busiestPool(result.pools)
  return top && top.busy > 1 ? overload(design, costs, result, top) : null
}

// Why the slowest against its own target: one endpoint's target can be twice another's
function slowProblem({ design, costs, goals, result }) {
  const late = result.endpoints.filter((e) => goals.p99[e.name] && (e.p99 > goals.p99[e.name] || e.over))
  if (!late.length) return null
  const worst = late.reduce((a, b) => (b.p99 / goals.p99[b.name] > a.p99 / goals.p99[a.name] ? b : a))
  return tooSlow(design, costs, result, worst, goals.p99[worst.name])
}

const CHECKS = { busy: busyProblem, p99: slowProblem }

module.exports = {
  id: 'load',
  paramsSchema: { type: 'object' },
  generate: (ctx) => generate(ctx),
  run: run(({ design, costs, goals, params }) => {
    const result = evaluate(design, costs, goals, { multiplier: params.multiplier })
    for (const check of params.checks) {
      const found = CHECKS[check]({ design, costs, goals, result })
      // Why the load named beside it: the same finding at 3 x the peak and at the peak need different work
      if (found) return params.multiplier === 1 ? found : `At ${params.multiplier} x the peak: ${found}`
    }
    return null
  }),
}
