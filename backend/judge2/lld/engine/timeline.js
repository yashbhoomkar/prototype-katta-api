// 60 simulated seconds in 100 ms steps (23 section 6, "Timeline"): the design under a load and a list of faults, with
// the queues' backlogs. Live requests are served first; queue readers get what is left (row 75).
'use strict'

const { evaluate } = require('./steady')

const STEP_S = 0.1
const SECONDS = 60

// Messages a second the readers can do now: their own pace, or what the parts they call have left after live requests
function paceOf(design, consumer, pools) {
  let pace = consumer.capacity
  for (const row of consumer.calls) {
    const part = design.parts.get(row.part)
    // Why passed over: a sleep is no part's work (meter/costs.js SLEEP); its time is already in the reader's pace
    if (!part) continue
    const pool = pools.find((p) => p.part === row.part && p.pool === part.model.pool(row.operation))
    // Why units too: the pool's load is counted in them (steady.js demandAt), so what is left is as well
    if (pool && row.count > 0) pace = Math.min(pace, Math.max(0, pool.capacity - pool.live) / (row.count * (row.units ?? 1)))
  }
  return pace
}

// { events, multiplierAt(t) } -> { steps: [{ t, errorRate }], backlog: { [part]: [per step] }, last: { [part]: its last step } }
function simulate(design, costs, goals, { events = [], multiplierAt = () => 1, seconds = SECONDS } = {}) {
  const steps = []
  const backlog = {}
  const last = {}
  for (let i = 0; i < Math.round(seconds / STEP_S); i++) {
    // Why from the step number and rounded: adding 0.1 six hundred times drifts, and a fault at 10 s must be at 10 s
    const t = Math.round(i * STEP_S * 10) / 10
    const at = evaluate(design, costs, goals, { events, t, multiplier: multiplierAt(t) })
    steps.push({ t, errorRate: at.errorRate })
    for (const c of at.consumers) {
      const series = backlog[c.part] || (backlog[c.part] = [])
      const waiting = (series.length ? series[series.length - 1] : 0) + c.perSecond * STEP_S
      const pace = paceOf(design, c, at.pools)
      series.push(Math.max(0, waiting - pace * STEP_S))
      last[c.part] = { pace, arriving: c.perSecond, ms: c.ms, calls: c.calls }
    }
  }
  return { steps, backlog, last }
}

module.exports = { simulate, paceOf, STEP_S, SECONDS }
