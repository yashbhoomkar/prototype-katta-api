// TestKind `chaos` (L-G15 a part dies, slow database, cache emptied): 60 simulated seconds at the peak with one fault
// at `at_s`. Errors must be back within the limit `recover_within_s` after it, and no queue may be left far behind.
'use strict'

const { generate, run } = require('../retest')
const { evaluate, busiestPool } = require('../../engine/steady')
const { simulate, STEP_S } = require('../../engine/timeline')
const { scenario } = require('../../engine/state')
const { FAULTS } = require('../../faults')
const { fmt, percent, overload, plural, unitWord } = require('../../engine/explain')
const { onPath } = require('./unit_down')

// The fullest of the parts `pick` allows, at the peak, or null. Why the peak: a fault hurts most where load is highest
function fullest(result, pick) {
  const pools = result.pools.filter((p) => pick(p.part))
  const top = busiestPool(pools)
  return top ? top.part : null
}

// Which part each fault hits, and how to say it. Why here and not in faults/: a fault says what happens to a part; which
// part is worst hit is the test's choice
const FAULT_PLANS = {
  kill: {
    target: ({ design, costs, result }) => fullest(result, (n) => onPath(design, costs).includes(n)),
    none: 'the design has no part that can lose a unit',
    params: (part) => ({ part, units: 1 }),
    what: (design, part) => `one ${unitWord(design.parts.get(part))} of ${part} dies`,
    why: ({ design, goals }, part) => {
      const p = design.parts.get(part)
      // Why its own words: the part comes back by itself, only too late; a replica is advised only when it is faster
      if (p.perGroup === 1 && p.standby) return ` Its built-in standby takes ${fmt(p.standby.failoverS)} s to take over.${p.failoverS < p.standby.failoverS ? ` A replica of your own takes over in ${fmt(p.failoverS)} s.` : ''}`
      if (p.perGroup === 1) return ` It has one ${unitWord(p)}, so nothing takes over. Add one.`
      if (p.kind !== 'server' || p.failoverS <= goals.recoverS) return ''
      return ` The health check in your load balancer file takes ${fmt(p.failoverS)} s (interval x unhealthy_threshold) to stop sending a dead copy its share.`
    },
  },
  slow: {
    target: ({ design, result }) => fullest(result, (n) => design.parts.get(n).model.database),
    none: 'the design has no database',
    params: (part, { factor }) => ({ part, factor }),
    what: (design, part, { factor }) => `${part} runs ${factor} x slower`,
    why: () => '',
  },
  flush: {
    // Why all of them: a restart or a deploy empties every cache at once
    target: ({ design }) => [...design.parts.values()].filter((p) => p.kind === 'cache' && !p.durable).map((p) => p.name).sort().join(', ') || null,
    none: 'the design has no cache',
    params: (part) => ({ part }),
    each: true,
    what: (design, part) => `${part} is emptied`,
    why: () => '',
  },
}

function lateErrors({ design, costs, goals, params }, plan, part, events) {
  const { steps, backlog, last } = simulate(design, costs, goals, { events })
  // Why from fault + recovery time on: errors before that are the time the design is allowed to take
  const late = steps.filter((s) => s.t >= params.at_s + goals.recoverS)
  const worst = late.reduce((a, b) => (b.errorRate > a.errorRate ? b : a), { errorRate: 0 })
  const start = `At ${params.at_s} s ${plan.what(design, part, params)}`
  if (worst.errorRate > goals.maxErrorRate) {
    const at = evaluate(design, costs, goals, { events, t: worst.t })
    const top = busiestPool(at.pools)
    return `${start}, and ${fmt(worst.t - params.at_s)} s later ${percent(worst.errorRate)} of requests still fail (the limit is ${percent(goals.maxErrorRate)}).${plan.why({ design, goals }, part)}${top && top.busy > 1 ? ` ${overload(design, costs, at, top, { emptied: params.fault === 'flush' })}` : ''}`
  }
  for (const [name, series] of Object.entries(backlog)) {
    const waiting = series[series.length - 1]
    const { pace, arriving } = last[name]
    // Why measured against the drain limit: a queue still emptying at its usual pace is not stuck
    if (waiting > Math.max(arriving * STEP_S, (pace - arriving) * goals.drainS)) return `${start}, and ${name} is left ${plural(Math.round(waiting), 'messages')} behind: it handles ${fmt(pace)} a second and ${fmt(arriving)} arrive.`
  }
  return null
}

module.exports = {
  id: 'chaos',
  // Why out: a test reads the advice each fault gives
  FAULT_PLANS,
  paramsSchema: { type: 'object' },
  generate: (ctx) => generate(ctx),
  run: run((given) => {
    const { design, costs, goals, params } = given
    const plan = FAULT_PLANS[params.fault]
    const result = evaluate(design, costs, goals)
    const part = plan.target({ design, costs, result })
    if (!part) return { skip: plan.none }
    const engine = scenario(design)
    for (const name of plan.each ? part.split(', ') : [part]) FAULTS[params.fault].applyToEngine(engine, plan.params(name, params), params.at_s)
    return lateErrors(given, plan, part, engine.events)
  }),
}
