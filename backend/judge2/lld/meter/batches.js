// What a queue or stream reader that takes several messages at once costs a message at the problem's load (23 section 6).
// Why this file exists: the sample's requests are 500 ms apart, so every reader in it takes one message, and one that
// writes once for a whole batch was billed a write a message. So for each reader that can take more, a burst of the
// sample's requests is queued in a world of its own, the reader's own code runs on what it takes, and the calls it
// made a message replace the sample's where batching changed them. Nothing is assumed about the code.
'use strict'

const { perRequest, callsIn, operationOf, HANDLER_KINDS, QUEUE_CALL, isWindowWrite } = require('./costs')
const { burstSteps, distinctKeys, SETTLE_MS } = require('./workload')
const { num } = require('../engine/numbers')

// Why 100: the largest batch any reader here takes (an Event Hubs trigger's maxEventBatchSize)
const MAX_BATCH = 100
// Why 4: each round is smaller than the one before, and two or three settle it; this only bounds the time
const MAX_ROUNDS = 4
// Why 200: a reader fed by one request in many would otherwise need thousands of requests for one batch; it then gets
// a smaller batch, which costs more, never less
const MAX_REQUESTS = 200
// Why 0.9: a round that would ask for a batch nearly as big as the one measured changes nothing that matters
const SETTLED = 0.9
// Why 5: the pollers a queue-triggered function starts with (runtime/katta/timeline.py FUNCTION_POLLERS)
const FUNCTION_POLLERS = 5
// Why: the CPU or start-up time around each message of a worker, and each run of a function, that no hop shows
const MESSAGE_MS = num('worker', 'per_message_cpu_overhead_ms')
const INVOKE_MS = num('function', 'invoke_overhead_ms')

// The calls that end a batch at its source
const ACK = /^(DeleteMessage|Commit)/

const keyOf = (part, operation) => `${part} ${operation}`
const causesOf = (hop) => hop.detail?.meter?.causes || []

// The handler hop of a delivery, or undefined. Why the first: one delivery is one reader's work (timeline.py)
const handlerOf = (delivery, kinds) => delivery.hops.find((h) => HANDLER_KINDS.has(kinds[h.part]))

// The readers of the sample's deliveries, each hop of theirs marked with its reader (`hop.reader`, which the copies
// meter.js billed() makes keep): [{ part, source }]. Why the mark before billing: a worker acknowledges in a later
// delivery with no handler hop, which only its source names.
function readersOf(deliveries, kinds) {
  const sources = new Map()
  for (const delivery of deliveries) {
    const handler = handlerOf(delivery, kinds)
    if (!handler) continue
    const take = delivery.hops.find((h) => h.part !== handler.part && QUEUE_CALL.test(h.operation) && causesOf(h).some((c) => c !== null))
    if (take && !sources.has(handler.part)) sources.set(handler.part, take.part)
  }
  const bySource = new Map([...sources].map(([reader, source]) => [source, reader]))
  for (const delivery of deliveries) {
    const handler = handlerOf(delivery, kinds)
    for (const hop of delivery.hops) {
      const reader = handler ? handler.part : bySource.get(hop.part)
      if (sources.has(reader)) hop.reader = reader
    }
  }
  return [...sources].map(([part, source]) => ({ part, source })).sort((a, b) => (a.part < b.part ? -1 : 1))
}

// What `reader` did for the messages of the requests `ids` in these deliveries: { messages, perId, takes, hops (its
// calls and its source's), busyMs, rows (per message), source (the row keys that are calls to its source) }.
function workOf(deliveries, reader, ids, kinds) {
  const perId = new Map()
  const hops = []
  let takes = 0
  let runs = 0
  let busyMs = 0
  let acks = 0
  let ackMs = 0
  for (const delivery of deliveries) {
    for (const hop of callsIn([delivery])) {
      const causes = causesOf(hop).filter((c) => ids.has(c))
      if (hop.reader !== reader.part || !causes.length) continue
      if (hop.part === reader.part) {
        if (isWindowWrite(hop, kinds)) continue
        runs++
        for (const id of causes) perId.set(id, (perId.get(id) || 0) + 1)
        continue
      }
      // Why a share for a pipeline: a window's write may cover records of requests outside `ids` too
      const shared = kinds[reader.part] === 'data-pipeline' && causesOf(hop).length > 1
      hops.push(shared ? { ...hop, weight: causes.length / causesOf(hop).length } : hop)
      const ms = hop.end_ms - hop.start_ms
      if (hop.part === reader.source && ACK.test(hop.operation)) {
        acks++
        ackMs += ms
      } else busyMs += ms
      // Why only the receive or poll: a delete or commit ends a batch, it does not take one
      if (hop.part === reader.source && /^(ReceiveMessage|Poll)/.test(hop.operation)) takes++
    }
  }
  const messages = [...perId.values()].reduce((a, b) => a + b, 0)
  // Why one ack a batch, though a queue's are deleted one by one here: at work a batch is deleted in one call, and ten
  // would make the reader look slower and so its batches bigger than they are
  busyMs += (kinds[reader.part] !== 'function' ? messages * MESSAGE_MS : runs * INVOKE_MS) + (acks ? (ackMs / acks) * (takes || 1) : 0)
  const source = new Set(hops.filter((h) => h.part === reader.source && QUEUE_CALL.test(h.operation)).map((h) => keyOf(h.part, operationOf(h))))
  // Why `batch`: a function is run once for all the messages it is handed, and its run limits are per run
  return { messages, perId, batch: runs ? messages / runs : 1, takes: takes || 1, hops, busyMs, rows: perRequest(hops, messages || 1, kinds), source }
}

// The row keys that differ between two lists of per-message rows, among those `of` picks.
function differing(a, b, of) {
  // Why the calls and the units both: a receive of ten messages is a tenth of a call a message, and still one unit each
  const counts = (rows) => new Map(rows.map((r) => [keyOf(r.part, r.operation), [r.count, r.count * (r.units ?? 1)]]))
  const [left, right] = [counts(a), counts(b)]
  const same = (key) => [0, 1].every((i) => Math.abs((left.get(key)?.[i] || 0) - (right.get(key)?.[i] || 0)) <= 1e-9)
  return [...new Set([...left.keys(), ...right.keys()])].filter((key) => of(key) && !same(key))
}

// The specs of a batch run. Why one partition: a batch comes from one partition, and the burst is the size of one
// partition's batch. Why a poll size for a stream's worker with no batch_size: a stream consumer at work polls many
// records and commits once, and the worker's default of one is the queue receive's.
function batchParts(parts, reader) {
  return parts.map((p) => {
    if (p.name === reader.source && p.kind === 'event-stream') return { ...p, meter_one_partition: true }
    if (p.name === reader.part && p.kind === 'worker' && p.batch_size === undefined) return { ...p, meter_poll: MAX_BATCH }
    return p
  })
}

// One run of a burst: { ok, work (workOf the burst), deliveries }. `apart`: each request's work done before the next is
// sent, which is the same requests with no batching.
function burstRun({ runtime, setup, workload, kinds, prepare }, reader, plans, distinct, apart) {
  const { setup: records, sends } = burstSteps(workload, plans, distinct)
  const drain = { drain_ms: 900000 }
  const steps = [...records, ...sends.flatMap((s) => (apart ? [s, { advance_ms: SETTLE_MS }] : [s])), drain]
  const out = runtime.runTest({ ...setup, parts: batchParts(setup.parts, reader), seed: workload.seed, meter: true, steps })
  if (!out.ok || out.stopped) return { ok: false }
  const results = out.steps.slice(records.length)
  const ids = new Set(results.flatMap((r) => (r.trace ? [r.trace.request_id] : [])))
  const deliveries = results.flatMap((r) => r.deliveries || [])
  // Why its own names: these deliveries are of another world than the sample's, whose ids they would repeat
  for (const d of deliveries) d.request_id = `batch-${reader.part}-${d.request_id}`
  prepare(deliveries)
  readersOf(deliveries, kinds)
  return { ok: true, work: workOf(deliveries, reader, ids, kinds), deliveries }
}

// Who reads a queue or stream at once, so each gets this share of the messages.
function unitsOf(specs, reader) {
  const own = specs[reader.part]
  const source = specs[reader.source]
  const partitions = source.kind === 'event-stream' ? source.partitions || 1 : null
  if (own.kind === 'worker' || own.kind === 'data-pipeline') return partitions ? Math.min(own.copies || 1, partitions) : own.copies || 1
  return partitions || FUNCTION_POLLERS
}

// One reader at the peak: the burst whose batch is the size it would see, or null when it takes one message at a time.
// The size settles where a batch holds what arrives while the one before it is worked on; the reader's own settings cap
// it (it takes no more than they allow, however much waits).
function batchOf(given, reader, sample) {
  const { setup, workload, specs } = given
  const own = specs[reader.part]
  const source = specs[reader.source]
  // Why not run at all: a queue's worker takes one message unless the canvas gives it more
  if (own.kind === 'worker' && source.kind === 'queue' && (own.batch_size || 1) === 1) return null
  // The requests that queued its messages, by endpoint and body, and how many messages each makes
  const variants = new Map()
  for (const [endpoint, list] of sample.samples) {
    for (const s of list) {
      const key = `${endpoint} ${s.template}`
      if (!variants.has(key)) variants.set(key, { name: endpoint, template: s.template, requests: 0, messages: 0 })
      const v = variants.get(key)
      v.requests++
      v.messages += sample.work.perId.get(s.trace.request_id) || 0
    }
  }
  const templates = (name) => [...variants.values()].filter((v) => v.name === name).length
  const share = Object.fromEntries(workload.endpoints.map((e) => [e.name, e.share]))
  const producers = [...variants.values()].filter((v) => v.messages)
    .map((v) => ({ ...v, rps: (workload.peakRps * share[v.name]) / templates(v.name), each: v.messages / v.requests }))
  const requests = producers.reduce((sum, v) => sum + v.rps, 0)
  const perUnit = producers.reduce((sum, v) => sum + v.rps * v.each, 0) / unitsOf(specs, reader)
  // Why this skips the run: a batch is at most as slow as its messages one by one, so when not even one arrives while
  // one is worked on, no batch of two ever builds up
  if (!requests || (perUnit * sample.work.busyMs) / sample.work.messages / 1000 < 1) return null
  const eachRequest = producers.reduce((sum, v) => sum + v.rps * v.each, 0) / requests
  let size = MAX_BATCH
  for (let round = 1; ; round++) {
    const total = Math.min(MAX_REQUESTS, Math.ceil(size / eachRequest))
    const plans = producers.map((v) => ({ name: v.name, template: v.template, count: Math.max(1, Math.round((total * v.rps) / requests)) }))
    const distinct = distinctKeys(size, workload.recordsToday || 1, workload.skew)
    const run = burstRun(given, reader, plans, distinct, false)
    // Why the sample's costs then: a burst that cannot run gives no discount
    if (!run.ok || !run.work.messages) return null
    const taken = run.work.messages / run.work.takes
    const arrives = Math.floor((perUnit * run.work.busyMs) / run.work.takes / 1000)
    if (taken < 2 || arrives < 2) return null
    if (arrives >= SETTLED * taken || round === MAX_ROUNDS) return { ...run, plans, distinct }
    size = Math.min(arrives, size - 1)
  }
}

// Replaces, in the sample's work, what batching changes. `samples`: Map of endpoint -> its samples (each { trace,
// after, template }); `consumers`: costs.js consumerCalls of the sample. Returns { consumers, deliveries (of the batch
// runs, for the query plans and for failures) }.
function applyBatches({ runtime, setup, workload, kinds, prepare }, readers, deliveries, samples, consumers) {
  const specs = Object.fromEntries(setup.parts.map((p) => [p.name, p]))
  const given = { runtime, setup, workload, kinds, prepare, specs }
  const ids = new Set([...samples.values()].flat().map((s) => s.trace.request_id))
  const seen = []
  let out = consumers
  for (const reader of readers) {
    const work = workOf(deliveries, reader, ids, kinds)
    if (!work.messages) continue
    const batch = batchOf(given, reader, { samples, work })
    if (!batch) continue
    seen.push(...batch.deliveries)
    const source = new Set([...work.source, ...batch.work.source])
    const own = (key) => !source.has(key)
    // Why the sample's source calls: those of one message a receive are what batching shares out
    const changed = new Set(differing(batch.work.rows, work.rows, (key) => source.has(key)))
    // Why a second run only when the reader's own calls changed: the same burst sent one at a time tells what batching
    // did from what the burst's data did (a key met again), and a reader that works message by message keeps its costs
    let batched = []
    if (differing(batch.work.rows, work.rows, own).length) {
      const single = burstRun(given, reader, batch.plans, batch.distinct, true)
      const ref = single.ok && single.work.messages ? single.work.rows : work.rows
      batched = differing(batch.work.rows, ref, own)
      for (const key of batched) changed.add(key)
    }
    if (!changed.size) continue
    // Why only a function whose own calls are shared: its start-up and its limit of runs are then per batch too
    // (engine/steady.js); one that works message by message is held to what it was held to
    const perRun = batched.length && kinds[reader.part] === 'function' && batch.work.batch > 1 ? { batch: batch.work.batch } : {}
    const kept = (hop) => !(hop.reader === reader.part && changed.has(keyOf(hop.part, operationOf(hop))))
    const added = batch.work.hops.filter((h) => changed.has(keyOf(h.part, operationOf(h))))
    for (const sample of [...samples.values()].flat()) {
      const messages = work.perId.get(sample.trace.request_id)
      // Why kept: meter.js metOf reads the calls as the sample made them
      sample.asRun = sample.asRun || sample.after
      sample.after = sample.after.map(({ hops }) => ({ hops: hops.filter(kept) }))
      if (messages) sample.after.push({ hops: added.map((h) => ({ ...h, weight: messages / batch.work.messages })) })
    }
    const rows = batch.work.rows.filter((r) => changed.has(keyOf(r.part, r.operation)) && !source.has(keyOf(r.part, r.operation)))
    out = out.map((c) => (c.part !== reader.part ? c : {
      ...c,
      ...perRun,
      calls: [...c.calls.filter((r) => !changed.has(keyOf(r.part, r.operation))), ...rows]
        .sort((a, b) => (keyOf(a.part, a.operation) < keyOf(b.part, b.operation) ? -1 : 1)),
    }))
  }
  return { consumers: out, deliveries: seen }
}

module.exports = { applyBatches, readersOf, workOf }
