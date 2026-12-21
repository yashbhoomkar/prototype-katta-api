'use strict'
// Check `within_target`. Why: "every endpoint answers fast enough and does not drop requests" is asked of a steady report by
// H-G07, H-G08, H-G10, H-G12 and the traffic-shape tests, so it is asked one way.
// params: { p99 (default true): the p99 must be within the endpoint's target; max_error_rate (default 0): errors allowed, 0 to 1 }.
// "Equal passes": a p99 exactly at the target is within it (the steady report already compares the rounded figure).
const EPS = 1e-9

module.exports = {
  id: 'within_target',
  check(report, params = {}) {
    const checkP99 = params.p99 ?? true
    const maxErr = params.max_error_rate ?? 0
    const bad = []
    for (const e of report.endpoints) {
      if (!e.served) bad.push({ endpoint: e.key, why: 'not_served', reason: `${e.key} is not served`, safe: `${e.key} is not served` })
      else if (e.errorRate > maxErr + EPS) bad.push({ endpoint: e.key, why: 'errors', errorRate: e.errorRate, reason: `${e.key} drops ${Math.round(e.errorRate * 1000) / 10} % of its requests`, safe: `${e.key} drops requests` })
      else if (checkP99 && !e.withinTarget) bad.push({ endpoint: e.key, why: 'slow', p99Ms: e.p99Ms, targetMs: e.targetMs, reason: `${e.key} p99 is ${Math.round(e.p99Ms * 10) / 10} ms; the target is ${e.targetMs} ms`, safe: `${e.key} is too slow` })
    }
    if (bad.length === 0) return { pass: true }
    return { pass: false, endpoints: bad, reason: bad.map((b) => b.reason).join('; ') + '.', safe: bad.map((b) => b.safe).join('; ') }
  },
}
