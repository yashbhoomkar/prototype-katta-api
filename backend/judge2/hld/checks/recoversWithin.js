'use strict'
// Check `recovers_within` (22 section 8; 21 section 13, row 39). Why per endpoint: errors on one endpoint (a create lost for exactly
// the 30 s a database takes to fail over) must not be hidden by the other endpoint's good traffic, so every endpoint is held to
// the limit on its own. "Within the limit" includes equal to it: errors that are back under the limit exactly `within_s` seconds
// after the fault pass.
// params: { max_error_rate, within_s, from_s } on a timeline report. from_s defaults to the first fault's time.
// An endpoint whose errors never settle under the limit (time null) fails with "did not recover".
const { timeToRecover, maxErrorRate } = require('../engine')

// Why a tolerance: recovery times are a whole number of 100 ms steps in floating point
const EPS = 1e-9

module.exports = {
  id: 'recovers_within',
  check(report, params) {
    const limit = params.max_error_rate
    const within = params.within_s
    const from = params.from_s ?? report.firstFaultS ?? 0
    const bad = []
    for (const e of report.endpoints) {
      const t = timeToRecover(report, { limit, fromS: from, endpoint: e.key })
      if (t !== null && t <= within + EPS) continue
      const peak = maxErrorRate(report, { endpoint: e.key })
      bad.push({
        endpoint: e.key,
        recoveredAfterS: t,
        peakErrorRate: peak.value,
        // Why apart: "the limit is 0 s" reads as a time to get back to normal; a limit of 0 means none may be refused at all
        reason: within === 0
          ? `${e.key}: errors peaked at ${Math.round(peak.value * 1000) / 10} %; this test allows at most ${Math.round(limit * 1000) / 10} % at any moment`
          : t === null
          ? `${e.key}: errors peaked at ${Math.round(peak.value * 1000) / 10} % and never got back under ${Math.round(limit * 1000) / 10} %`
          : `${e.key}: errors peaked at ${Math.round(peak.value * 1000) / 10} % and took ${t} s to get back under ${Math.round(limit * 1000) / 10} %; the limit is ${within} s`,
        safe: `${e.key}: errors did not recover in time`,
      })
    }
    if (bad.length === 0) return { pass: true }
    return { pass: false, endpoints: bad, reason: bad.map((b) => b.reason).join('; ') + '.', safe: bad.map((b) => b.safe).join('; ') }
  },
}
