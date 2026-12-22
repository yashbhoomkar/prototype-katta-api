// The calls of sampled requests, counted per part and operation (23-LLD-JUDGE-PLAN.md section 3, MeasuredCosts).
// Why its own file: the arithmetic over traces, apart from running them (meter.js) and from the models.
'use strict'

// Why dropped: main.py is the front door drawn for the reader, not a part with capacity
const NOT_A_PART = 'main.py'
// Why: an HTTP hop is named by its method and concrete path (/links/a8Kq2); the engine needs one row per method
const HTTP_OPERATION = /^([A-Z]+) \/.*$/

// The hops of a list of traces that are calls to parts.
const callsIn = (traces) => traces.flatMap((t) => t.hops.filter((h) => h.part !== NOT_A_PART))
// Why the key holds both: one part is called for different work (SELECT, INSERT) that costs differently
const keyOf = (row) => `${row.part} ${row.operation}`

// The hops of many requests -> [{ part, kind, operation, count (per request), bytes (per call) }], in a fixed order.
// `requests` divides the counts; `kinds` maps a part to its kind.
function perRequest(hops, requests, kinds) {
  const rows = new Map()
  for (const hop of hops) {
    const operation = hop.operation.replace(HTTP_OPERATION, '$1')
    const key = keyOf({ part: hop.part, operation })
    if (!rows.has(key)) rows.set(key, { part: hop.part, kind: kinds[hop.part], operation, calls: 0, size: 0 })
    const row = rows.get(key)
    row.calls++
    row.size += (hop.detail && hop.detail.meter && hop.detail.meter.bytes) || 0
  }
  return [...rows.keys()].sort().map((key) => {
    const { calls, size, ...row } = rows.get(key)
    return { ...row, count: calls / requests, bytes: Math.round(size / calls) }
  })
}

// Why both sides of a sample: work before the answer sets the latency; work after it (queue readers) only the load
const summarize = (samples, kinds) => ({
  calls: perRequest(callsIn(samples.map((s) => s.trace)), samples.length, kinds),
  after: perRequest(callsIn(samples.flatMap((s) => s.after)), samples.length, kinds),
})

// ratio x the rows on a hit + (1 - ratio) x the rows on a miss, row by row (section 6).
function mix(hit, miss, ratio) {
  const rows = new Map()
  for (const [list, weight] of [[hit, ratio], [miss, 1 - ratio]]) {
    for (const { count, bytes, ...row } of list) {
      const key = keyOf(row)
      const sum = rows.get(key) || { ...row, count: 0, size: 0 }
      sum.count += count * weight
      sum.size += count * weight * bytes
      rows.set(key, sum)
    }
  }
  // Why dropped at 0: a call only the other side makes, at a ratio of exactly 0 or 1, is no load
  return [...rows.keys()].sort().map((key) => rows.get(key)).filter((r) => r.count > 0)
    .map(({ size, ...row }) => ({ ...row, bytes: Math.round(size / row.count) }))
}

module.exports = { summarize, perRequest, callsIn, mix }
