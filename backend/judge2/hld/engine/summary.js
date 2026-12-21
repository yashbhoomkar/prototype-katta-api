'use strict'
// Why this file exists: the checks of H6 (`recovers_within`, `under_busy`, `drains_within`) compare a timeline report with the
// problem's limits, and each would otherwise walk the arrays itself. These helpers answer the three questions they ask (how bad did
// errors get, how long until they were back under the limit, how long did a queue get), once, the same way for every check.
// They read a report from runTimeline and know nothing of tests or verdicts. Pure: no clock, no randomness.
const { r12 } = require('../load/problemSpec')

// Why a tolerance: error rates are rounded to 12 decimals, so "exactly at the limit" must not read as a breach by rounding noise
const EPS = 1e-9

const secondsOf = (report, i) => (i * report.stepMs) / 1000

// Why one series function: "the error rate" means one endpoint's, or the whole service's (failed attempts over attempts, so a
// busy endpoint counts for more); a check picks which, and both come from the same arrays.
function errorSeries(report, endpoint) {
  if (endpoint !== undefined && endpoint !== null) {
    const e = report.endpoints.find((x) => x.key === endpoint)
    if (!e) throw new RangeError(`no endpoint "${endpoint}" in the report`)
    return e.errorRate
  }
  return Array.from({ length: report.steps }, (_, i) => {
    let failed = 0
    let all = 0
    for (const e of report.endpoints) {
      failed += e.dropped[i]
      all += e.rate[i]
    }
    return all > 0 ? r12(failed / all) : 0
  })
}

// Why: "max error rate" is the number the reader is shown ("errors peaked at 33 % at 10.0 s"). `endpoint` narrows it to one
// endpoint; without it, it is the whole service. Returns { value, atS } (the first step of the peak).
function maxErrorRate(report, { endpoint } = {}) {
  const s = errorSeries(report, endpoint)
  let best = { value: 0, atS: 0 }
  for (let i = 0; i < s.length; i++) if (s[i] > best.value) best = { value: s[i], atS: secondsOf(report, i) }
  return best
}

// Why "the end of the last breach": a design has recovered when errors are under the limit and STAY there; an error rate that dips
// and comes back has not recovered. `fromS` is when the clock starts (default: the first fault; 0 when there is none), so the
// answer is "seconds after the failure". Returns 0 when errors were never over the limit after `fromS`, and null when they are
// still over it at the end of the run (never recovered).
function timeToRecover(report, { limit, fromS, endpoint } = {}) {
  if (typeof limit !== 'number' || !(limit >= 0)) throw new RangeError(`timeToRecover needs a limit from 0, got ${JSON.stringify(limit)}`)
  const start = fromS ?? report.firstFaultS ?? 0
  const s = errorSeries(report, endpoint)
  const first = Math.max(0, Math.ceil((start * 1000) / report.stepMs - 1e-9))
  let lastBreach = -1
  for (let i = first; i < s.length; i++) if (s[i] > limit + EPS) lastBreach = i
  if (lastBreach === -1) return 0
  if (lastBreach === s.length - 1) return null
  return r12(Math.max(0, secondsOf(report, lastBreach + 1) - start))
}

// Why a part filter: the backlog check asks about one queue (the busiest store, a worker's queue); without one it is the longest
// queue anywhere. A queue is in requests; `limit` names the group (reads, writes) it belongs to. Returns { value, part, limit, atS }.
function peakQueue(report, { part } = {}) {
  let best = { value: 0, part: null, limit: null, atS: 0 }
  for (const p of report.parts) {
    if (part !== undefined && p.id !== part) continue
    for (const g of p.groups) {
      for (let i = 0; i < g.queue.length; i++) if (g.queue[i] > best.value) best = { value: g.queue[i], part: p.id, limit: g.limit, atS: secondsOf(report, i) }
    }
  }
  return best
}

// Why: the speed check (H-G07 at a failure) asks how slow an endpoint got. Returns { value, atS }.
function maxP99Ms(report, endpoint) {
  const e = report.endpoints.find((x) => x.key === endpoint)
  if (!e) throw new RangeError(`no endpoint "${endpoint}" in the report`)
  let best = { value: 0, atS: 0 }
  for (let i = 0; i < e.p99Ms.length; i++) if (e.p99Ms[i] > best.value) best = { value: e.p99Ms[i], atS: secondsOf(report, i) }
  return best
}

// Why: H-G15 slows "the busiest store", and which part that is comes from the steady report at the peak (the same busy % the
// reader sees), not from the timeline. Ties go to the first part in drawing order, so the answer is the same every time.
// `steady` is a runSteady report; returns the part id, or null when no part has that role.
function busiestOfRole(steady, role) {
  let best = null
  for (const p of steady.parts) if (p.role === role && (best === null || p.busy > best.busy)) best = p
  return best === null ? null : best.id
}

module.exports = { busiestOfRole, errorSeries, maxErrorRate, timeToRecover, peakQueue, maxP99Ms }
