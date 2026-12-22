// TestKind `backlog` (L-G15): a burst of `burst` x the peak for `burst_s` seconds; every queue must be empty again
// within the problem's limit after it.
'use strict'

const { generate, run } = require('../retest')
const { simulate } = require('../../engine/timeline')
const { evaluate } = require('../../engine/steady')
const { fmt, plural, perMessage } = require('../../engine/explain')

module.exports = {
  id: 'backlog',
  paramsSchema: { type: 'object' },
  generate: (ctx) => generate(ctx, ['queue']),
  run: run(({ design, costs, goals, params }) => {
    if (!costs.consumers.length) return { skip: 'the design has no queue with a reader' }
    const end = params.at_s + params.burst_s
    const { backlog, last } = simulate(design, costs, goals, {
      multiplierAt: (t) => (t >= params.at_s && t < end ? params.burst : 1),
      // Why one step more: the check is made at the limit itself
      seconds: end + goals.drainS + 1,
    })
    for (const [name, series] of Object.entries(backlog).sort()) {
      // Why one message is nothing: with 100 ms steps the last arrival may still be on its way
      const left = series[series.length - 1]
      if (left < 1) continue
      const { pace, arriving } = last[name]
      const result = evaluate(design, costs, goals)
      return `${name}: ${fmt(goals.drainS)} s after a burst of ${params.burst} x the peak, ${plural(Math.round(left), 'messages')} still wait. It handles ${fmt(pace)} a second and ${fmt(arriving)} arrive at the peak.${perMessage(design, result, name)}`
    }
    return null
  }),
}
