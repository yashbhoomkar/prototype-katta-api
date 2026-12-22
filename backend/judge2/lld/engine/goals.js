// What the design is held to, from problem.yaml: the peak, the skew, the data and the targets (23 section 6).
'use strict'

const { dataSize } = require('../meter/workload')

const nameOf = (e) => `${e.method} ${e.path}`
// Why these when a problem gives none: 1 % errors and 30 s are what problem.yaml of the first problem asks, and a queue
// has the same time to empty. Claude's choice, owner to confirm.
const DEFAULTS = Object.freeze({ max_error_rate: 0.01, recover_within_s: 30, queue_drain_within_s: 30 })

// Why plain data: it rides in the test row, so a run of the suite needs nothing but the row and the design
function goalsOf(problem, workload) {
  const targets = { ...DEFAULTS, ...problem.targets }
  const data = dataSize(problem)
  const entities = (problem.data && problem.data.entities) || []
  const perDay = entities.reduce((sum, e) => sum + (e.growth_per_day || 0), 0)
  const writes = problem.endpoints.filter((e) => e.safe_to_retry !== true).reduce((sum, e) => sum + (e.traffic_share || 0), 0)
  return {
    peakRps: workload.peakRps,
    skew: workload.skew,
    records: data.records,
    recordBytes: data.bytes,
    days: (problem.data && problem.data.horizon_days) || 0,
    perDay,
    // Why from the creates: the peak says how many records a second are made at the busiest, the growth how many on
    // average; the difference is how peaky the day is. 1 when the problem gives no growth.
    peakToAverage: perDay && writes ? Math.max(1, (workload.peakRps * writes) / (perDay / 86400)) : 1,
    reads: new Set(problem.endpoints.filter((e) => e.safe_to_retry === true).map(nameOf)),
    p99: Object.fromEntries(problem.endpoints.map((e) => [nameOf(e), (e.target && e.target.p99_ms) || null])),
    maxErrorRate: targets.max_error_rate,
    recoverS: targets.recover_within_s,
    drainS: targets.queue_drain_within_s,
  }
}

module.exports = { goalsOf }
