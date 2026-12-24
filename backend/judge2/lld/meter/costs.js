// The calls of sampled requests, counted per part and operation (23-LLD-JUDGE-PLAN.md section 3, MeasuredCosts).
// Why its own file: the arithmetic over traces, apart from running them (meter.js) and from the models.
'use strict'

const { sqlOperation } = require('./sqlPricing')

// The name of a time.sleep hop (world.py adds it for the meter only). Its row's `count` is milliseconds slept per request,
// not calls: it is no part, so it loads nothing, but the request or message waits for it (engine/steady.js).
const SLEEP = 'time.sleep'
// Why dropped: main.py is the front door drawn for the reader, not a part with capacity
const NOT_A_PART = 'main.py'
// Why: an HTTP hop is named by its method and concrete path (/links/a8Kq2); the engine needs one row per method
const HTTP_OPERATION = /^([A-Z]+) \/.*$/
// Why these kinds: they run the reader's code for a message that waited
const HANDLER_KINDS = new Set(['worker', 'function', 'data-pipeline'])
// Why by name: the calls a queue reader makes to its source around each message (SQS and Kafka names, as the traces
// have them). A stream's Poll and Commit too: left in, they were charged on top of the reader's fixed source calls.
const QUEUE_CALL = /^(ReceiveMessage|DeleteMessage|ChangeMessageVisibility|Poll|Commit)/
// Why not a message: a data pipeline's `write` runs once a window for the records its `transform` hops already counted
const isWindowWrite = (hop, kinds) => kinds[hop.part] === 'data-pipeline' && hop.operation === 'write'

// The hops of a list of traces that are calls to parts.
const callsIn = (traces) => traces.flatMap((t) => t.hops.filter((h) => h.part !== NOT_A_PART))
// Why the key holds both: one part is called for different work (SELECT, INSERT) that costs differently
const keyOf = (row) => `${row.part} ${row.operation}`

// Why: an HTTP call is its method only, so the same call to different paths is one row
const operationOf = (hop) => sqlOperation(hop) || hop.operation.replace(HTTP_OPERATION, '$1')

// What one call may weigh beside its bytes, with the value of a call that says nothing: `units` of its pool's capacity
// (a statement that changes many rows), and the row locks it takes (`holds`) and for how long (`heldMs`).
const EXTRAS = Object.freeze({ units: 1, holds: 0, heldMs: 0 })

// Adds `weight` calls of `call` (a row or a hop's meter facts) to the sums of a row.
// Why only what some call said: a row with nothing special keeps the shape, and the numbers, it always had
function addExtras(row, call, weight) {
  for (const [name, plain] of Object.entries(EXTRAS)) {
    if (call[name] === undefined && row[name] === undefined) continue
    // Why: the calls added before the first one that said something count at the plain value
    if (row[name] === undefined) row[name] = plain * row.calls
    row[name] += weight * (call[name] ?? plain)
  }
  row.calls += weight
}

// The sums of addExtras as values per call. Why dropped at the plain `units`: the engine reads a missing one as that
function perCall(row, calls) {
  for (const name of Object.keys(EXTRAS)) if (row[name] !== undefined) row[name] /= calls
  if (row.units === EXTRAS.units) delete row.units
  return row
}

// The hops of many requests -> [{ part, kind, operation, count (per request), bytes (per call) }], in a fixed order.
// `requests` divides the counts; `kinds` maps a part to its kind.
function perRequest(hops, requests, kinds) {
  const rows = new Map()
  for (const hop of hops) {
    const operation = operationOf(hop)
    const key = keyOf({ part: hop.part, operation })
    if (!rows.has(key)) rows.set(key, { part: hop.part, kind: kinds[hop.part], operation, calls: 0, size: 0 })
    const row = rows.get(key)
    // Why a weight: a call made for a batch of messages is shared by the requests that queued them (meter.js billed)
    // Why times the milliseconds for a sleep: two sleeps of 100 ms must weigh what one of 200 ms does
    const weight = (hop.weight ?? 1) * (hop.part === SLEEP ? hop.detail.meter.ms : 1)
    addExtras(row, (hop.detail && hop.detail.meter) || {}, weight)
    row.size += weight * ((hop.detail && hop.detail.meter && hop.detail.meter.bytes) || 0)
  }
  return [...rows.keys()].sort().map((key) => {
    const { calls, size, ...row } = rows.get(key)
    return { ...perCall(row, calls), count: calls / requests, bytes: Math.round(size / calls) }
  })
}

// Why both sides of a sample: work before the answer sets the latency; work after it (queue readers) only the load
const summarize = (samples, kinds) => ({
  calls: perRequest(callsIn(samples.map((s) => s.trace)), samples.length, kinds),
  after: perRequest(callsIn(samples.flatMap((s) => s.after)), samples.length, kinds),
})

// The calls each queue reader makes for one message: [{ part, kind, calls }]. Why apart from `after`: the engine needs
// how long one message takes, which is that reader's own calls and no one else's.
// Why in this order: a reader's calls follow its own hop, until the next reader's hop or the next queue call.
function consumerCalls(traces, kinds) {
  // Why the batched ones left out: the sample's messages go one at a time; only its records, made one after another,
  // are taken several at once, and a run for ten messages counted as one message made each look ten times as dear
  const single = traces.filter((t) => !t.hops.some((h) => HANDLER_KINDS.has(kinds[h.part]) && !isWindowWrite(h, kinds) && h.detail?.meter?.causes?.length > 1))
  const readers = new Map()
  for (const trace of single) {
    let current = null
    for (const hop of callsIn([trace])) {
      const kind = kinds[hop.part]
      if (HANDLER_KINDS.has(kind)) {
        if (!readers.has(hop.part)) readers.set(hop.part, { part: hop.part, kind, messages: 0, hops: [] })
        current = readers.get(hop.part)
        // Why still `current`: the calls of a write are shared over the records
        if (!isWindowWrite(hop, kinds)) current.messages++
      // Why the queue's own calls left out: receive and delete are the reader's fixed cost (capacity.yaml)
      } else if (QUEUE_CALL.test(hop.operation)) current = null
      else if (current) current.hops.push(hop)
    }
  }
  // Why only readers with a message: a sample may hold a window's write and none of its records
  return [...readers.keys()].sort().filter((name) => readers.get(name).messages).map((name) => {
    const { hops, messages, ...reader } = readers.get(name)
    return { ...reader, calls: perRequest(hops, messages, kinds) }
  })
}

// ratio x the rows on a hit + (1 - ratio) x the rows on a miss, row by row (section 6).
function mix(hit, miss, ratio) {
  const rows = new Map()
  for (const [list, weight] of [[hit, ratio], [miss, 1 - ratio]]) {
    for (const { count, bytes, units, holds, heldMs, ...row } of list) {
      const key = keyOf(row)
      const sum = rows.get(key) || { ...row, calls: 0, size: 0 }
      addExtras(sum, { units, holds, heldMs }, count * weight)
      sum.size += count * weight * bytes
      rows.set(key, sum)
    }
  }
  // Why dropped at 0: a call only the other side makes, at a ratio of exactly 0 or 1, is no load
  return [...rows.keys()].sort().map((key) => rows.get(key)).filter((r) => r.calls > 0)
    .map(({ size, calls, ...row }) => ({ ...perCall(row, calls), count: calls, bytes: Math.round(size / calls) }))
}

module.exports = { HANDLER_KINDS, isWindowWrite, QUEUE_CALL, SLEEP, summarize, perRequest, callsIn, operationOf, mix, consumerCalls, addExtras, perCall }
