// The meter (L10a; 23-LLD-JUDGE-PLAN.md sections 4 step 5 and 6): sends the problem's sample workload through the
// reader's own files once, reads the traces, and gives MeasuredCosts (schema/measured.schema.json): what each request
// makes each part do, the queries' plans, and the caches' hit ratios. The engine (L-G15) reads nothing else of a design.
'use strict'

const { summarize, perRequest, callsIn, operationOf, mix, consumerCalls } = require('./costs')
const { SETTLE_MS } = require('./workload')
const { hitRatio } = require('./hitRatio')
const { priceSql } = require('./sqlPricing')
const { modelFor } = require('../engine/models')
const { queries, tableRows } = require('./queryPlans')
const { applyBatches, readersOf } = require('./batches')
const { settingsFor } = require('../load/genericTests')
const { responseOf } = require('../tests/steps')

// Why by kind, as data: how to drop what a part has cached, so a new caching kind is one line here
const DROP = Object.freeze({ cache: 'flush', cdn: 'purge' })
// Why these: the kinds whose reads can go through a whole table (L-G14)
const TABLE_KINDS = new Set(['sql-database', 'document-database', 'key-value-store'])
// Why this order: a CDN is always in front of the servers that read a cache (stepsFor)
const FRONT_FIRST = Object.freeze({ cdn: 0, cache: 1 })
// The workload's steps for one design: `drop`, `sizes` and `relevel` become actions and sends for the parts it has.
function stepsFor(workload, parts) {
  const act = (list, pick) => ({ actions: list.map(pick).filter(Boolean) })
  const dropOf = (list) => act(list, (p) => DROP[p.kind] && { part: p.name, action: DROP[p.kind] })
  const drop = dropOf(parts)
  const sizes = act(parts, (p) => TABLE_KINDS.has(p.kind) && { part: p.name, action: 'sizes' })
  const caching = parts.filter((p) => DROP[p.kind]).sort((a, b) => FRONT_FIRST[a.kind] - FRONT_FIRST[b.kind])
  // Why: with two caches, a send after dropping all and one after it never shows the second one hitting; dropping each
  // alone (and the front ones together) does, so every cache is priced by its own hits. One cache needs none of this.
  const colder = caching.length < 2 ? [] : [...caching.map((p) => [p]), ...caching.slice(2).map((_, i) => caching.slice(0, i + 2))]
  return workload.steps.flatMap((s) => {
    if (s.relevel) return colder.flatMap((list) => [dropOf(list), s.relevel, { advance_ms: SETTLE_MS }])
    return [s.drop ? drop : s.sizes ? sizes : s]
  })
}

// A hop's cache facts when it was a read of a cache, else null. Why optional: a hop the timeline opened has none.
const cacheRead = (hop) => (hop.detail?.meter?.cache?.read ? hop.detail.meter.cache : null)

// One delivery's calls, split by the request that caused each (`hop.detail.meter.causes`, one per message): a Map from
// that request's sample, or null for a timer, to its share of the hops. Why by cause and not by time: queued work is
// often done after later requests were sent, and the warm-up's work is nobody's.
function billed(delivery, byRequest) {
  const shares = new Map()
  for (const hop of delivery.hops) {
    const causes = hop.detail?.meter?.causes || [null]
    for (const cause of causes) {
      const owner = cause === null ? null : byRequest.get(cause)
      // Why skipped: a request that is not measured (the warm-up) pays for its own later work
      if (owner === undefined) continue
      if (!shares.has(owner)) shares.set(owner, [])
      shares.get(owner).push(causes.length === 1 ? hop : { ...hop, weight: 1 / causes.length })
    }
  }
  return shares
}

// The results of the run, sorted out: the measured requests by endpoint (each with the work it caused after its
// answer), the timer's work, every trace, and the two table counts.
function collect(steps, results, kinds) {
  const samples = new Map()
  const byRequest = new Map()
  const traces = []
  const background = []
  const deliveries = []
  const counts = []
  let elapsed = 0
  // Why before billing, and all at once: a share is a copy of a hop and must keep its reader, and a delete may come in a
  // later step than the receive that names the reader (batches.js)
  const readers = readersOf(results.flatMap((r) => r.deliveries || []), kinds)
  results.forEach((result, i) => {
    const step = steps[i]
    if (result.trace) {
      traces.push(result.trace)
      if (!step.mark) return
      // Why the request as sent: the same request again asks for the same key (metOf)
      const sample = { trace: result.trace, after: [], key: JSON.stringify(step.send), template: step.mark.template }
      if (!samples.has(step.mark.endpoint)) samples.set(step.mark.endpoint, [])
      samples.get(step.mark.endpoint).push(sample)
      byRequest.set(result.trace.request_id, sample)
    } else if (result.deliveries) {
      elapsed += result.advance_ms
      for (const d of result.deliveries) {
        traces.push(d)
        deliveries.push(d)
        for (const [sample, hops] of billed(d, byRequest)) (sample ? sample.after : background).push({ hops })
      }
    } else if (result.results && step.actions.some((action) => action.action === 'sizes')) {
      counts.push(Object.fromEntries(step.actions.map((action, k) => [action.part, result.results[k]])))
    }
  })
  return { samples, traces, background, deliveries, counts, readers, seconds: elapsed / 1000 }
}

// Counts a stand-in text at the size it stands for (workload.js standInOf), in the bytes of each call and the weight of
// each cache entry, so node memory and bandwidth are asked for what the real data needs. A value at least as long as
// the text holds it, once for each whole length. Why in place: every row and cache number is read from these hops
function restate(traces, standIn) {
  if (!standIn) return
  const grow = (n) => n + Math.floor(n / standIn.length) * (standIn.bytes - standIn.length)
  for (const hop of traces.flatMap((t) => t.hops)) {
    const meter = hop.detail && hop.detail.meter
    if (!meter) continue
    if (meter.bytes) meter.bytes = grow(meter.bytes)
    if (meter.cache && meter.cache.entry_bytes) meter.cache.entry_bytes = grow(meter.cache.entry_bytes)
  }
}

// Which calls went together: each distinct set of [part, operation] that one request made, before and after its answer,
// with the numbers of the distinct requests that made it. The engine reads from it whether a request meets one of two
// stores or both, and how many keys went to each. Why a batch's shared hops left out: they are several requests' work,
// and say nothing about one.
function metOf(samples) {
  const keys = new Map()
  const sets = new Map()
  for (const sample of samples) {
    if (!keys.has(sample.key)) keys.set(sample.key, keys.size)
    // Why as it ran when batches.js changed `after`: which calls one request caused does not depend on batching
    const calls = [...new Set(callsIn([sample.trace, ...(sample.asRun || sample.after)]).filter((h) => h.weight === undefined).map((h) => JSON.stringify([h.part, operationOf(h)])))].sort()
    const id = `[${calls.join(',')}]`
    if (!sets.has(id)) sets.set(id, new Set())
    sets.get(id).add(keys.get(sample.key))
  }
  return [...sets.keys()].sort().map((id) => ({ calls: JSON.parse(id), keys: [...sets.get(id)] }))
}

// What one request's cache reads of `part` did: true all hit, false some missed, null it did not read it.
function hitOf(sample, part) {
  const reads = sample.trace.hops.filter((h) => h.part === part).map(cacheRead).filter(Boolean)
  return reads.length ? reads.every((r) => r.hit) : null
}

// What each entry a missing request filled weighs and how long it lives: one per missed key, as the request left it.
// Why only these: the model prices an entry that a later read of the same key can hit, so a write by another request
// (a counter, a create's SET) or to another key says nothing about that entry.
function fillsOf(sample, part) {
  const hops = callsIn([sample.trace, ...sample.after]).filter((h) => h.part === part).map((h) => h.detail?.meter?.cache).filter(Boolean)
  const missed = new Map()
  hops.forEach((h, i) => {
    // Why from the first miss on: a write before the read did not come from this miss
    if (h.read && !h.hit) for (const key of h.keys) if (!missed.has(key)) missed.set(key, i)
  })
  return [...missed].map(([key, from]) => {
    let fill = null
    for (const h of hops.slice(from)) {
      // Why later hops too: HSET then EXPIRE is one fill, and only the second says how long it lives
      if (h.keys.includes(key) && (h.fill || (fill && h.entry_bytes !== null))) fill = h
    }
    return fill
  }).filter(Boolean)
}

// The caches an endpoint's requests read, in the order the one that reads most (a miss all the way) reads them.
function cachesOf(samples) {
  const reads = samples.map((s) => [...new Set(s.trace.hops.filter(cacheRead).map((h) => h.part))])
  return [...new Set(reads.sort((a, b) => b.length - a.length).flat())]
}

// The caches a request read, in the order it read them, as { part, hit }
const readsOf = (sample) => sample.trace.hops.map((h) => cacheRead(h) && { part: h.part, hit: cacheRead(h).hit }).filter(Boolean)

// The caches in front of `part` for one endpoint (a CDN before a cache): a request that missed one went on to read
// `part`, and one it answered never did. Why both: two caches that split the keys are never read by the same request,
// so neither is in front of the other.
function inFrontOf(endpoint, part) {
  const wentOn = (s, other) => {
    const reads = readsOf(s)
    const missed = reads.findIndex((r) => r.part === other && !r.hit)
    return missed >= 0 && reads.slice(missed + 1).some((r) => r.part === part)
  }
  return endpoint.caches.filter((other) => other !== part &&
    endpoint.samples.some((s) => wentOn(s, other)) &&
    !endpoint.samples.some((s) => hitOf(s, other) === true && hitOf(s, part) !== null))
}

// One cache's numbers from the traces and the design: what it was told, what an entry weighs, how often it is read.
function cacheFacts(part, spec, endpoints, workload, nodeBytes, ratios) {
  const hops = callsIn(endpoints.flatMap((e) => e.samples).flatMap((s) => [s.trace, ...s.after])).filter((h) => h.part === part)
  const facts = hops.map((h) => h.detail?.meter?.cache).filter(Boolean)
  // Why only fills of a miss path: an entry nothing writes after a miss is not there to hit
  const misses = endpoints.filter((e) => e.caches.includes(part)).map((e) => ({ ...e, missed: e.samples.filter((s) => hitOf(s, part) === false) }))
  const fills = misses.flatMap((e) => e.missed).flatMap((s) => fillsOf(s, part))
  const mean = (values) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null)
  const entryBytes = mean(fills.map((f) => f.entry_bytes).filter((v) => v !== null))
  const ttlMs = mean(fills.map((f) => f.ttl_ms).filter((v) => v !== null))
  const settings = facts[0]
  const sizes = spec.sizes || {}
  // Why times the shards: each holds its own part of the keys, up to maxmemory and never more than the node has
  const memoryBytes = settings.node_bound ? Math.min(settings.max_bytes || Infinity, nodeBytes) * (sizes.shards || sizes.nodes || 1) : null
  const readsPerSecond = misses.reduce((sum, e) => {
    const front = inFrontOf(e, part)
    // Why the requests no front cache answered: among them, the share that reads this one is the share of the traffic
    // that gets to it (half, when two caches split the keys)
    const cold = e.samples.filter((s) => front.every((other) => hitOf(s, other) !== true))
    const from = cold.length ? cold : e.samples
    const reads = from.reduce((total, s) => {
      const read = readsOf(s)
      const own = read.filter((r) => r.part === part).length
      if (!own) return total
      // Why: only what the caches in front of it, on this request's own way, missed reaches this one
      const before = new Set(read.slice(0, read.findIndex((r) => r.part === part)).map((r) => r.part))
      return total + own * front.filter((other) => before.has(other)).reduce((reach, other) => reach * (1 - (ratios[other] || 0)), 1)
    }, 0)
    return sum + (workload.peakRps * e.share * reads) / from.length
  }, 0)
  const ratio = fills.length
    ? hitRatio({
      // Why today's records: the peak is today's traffic, so the cache is judged against the links there are today
      keys: workload.recordsToday,
      ...workload.skew,
      readsPerSecond,
      entryBytes: entryBytes || 0,
      capacityBytes: memoryBytes === null ? Infinity : memoryBytes,
      policy: settings.policy,
      ttlSeconds: ttlMs === null ? null : ttlMs / 1000,
    })
    : 0
  return {
    part, kind: spec.kind, policy: settings.policy, memoryBytes,
    entryBytes: entryBytes === null ? null : Math.round(entryBytes),
    ttlSeconds: ttlMs === null ? null : Math.round(ttlMs / 100) / 10,
    keys: workload.recordsToday, readsPerSecond, hitRatio: ratio,
  }
}

// Each cache's numbers, the front ones first. Why in that order: a cache behind another is judged on what gets to it.
function allCacheFacts(endpoints, specs, workload, nodeBytes) {
  const depth = (part) => Math.max(0, ...endpoints.filter((e) => e.caches.includes(part)).map((e) => inFrontOf(e, part).length))
  const parts = [...new Set(endpoints.flatMap((e) => e.caches))].sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : 1))
  const ratios = {}
  return parts.map((part) => {
    const facts = cacheFacts(part, specs[part], endpoints, workload, nodeBytes, ratios)
    ratios[part] = facts.hitRatio
    return facts
  }).sort((a, b) => (a.part < b.part ? -1 : 1))
}

// What requests cost: the calls, and when a cache was read its ratio and both sides apart, each side the same again for
// the next cache. `order`: the endpoint's caches not yet split on.
function sideOf(samples, order, caches, kinds) {
  // Why a cache that some request reads first: split on a further one, the requests the front one answered would count
  // as never having needed it
  const firsts = new Set(samples.map((s) => readsOf(s).find((r) => order.includes(r.part))?.part))
  const part = order.find((p) => firsts.has(p))
  if (!part) return summarize(samples, kinds)
  const cache = caches.find((c) => c.part === part)
  const rest = order.filter((p) => p !== part)
  // Why apart from the misses: a request that never read this cache (its key lives in another) did not miss it
  const readers = samples.filter((s) => hitOf(s, part) !== null)
  const others = samples.filter((s) => hitOf(s, part) === null)
  const hits = readers.filter((s) => hitOf(s, part) === true)
  const misses = readers.filter((s) => hitOf(s, part) === false)
  // Why each falls back on the other: with no hit (the cache held nothing) or no miss seen (a value the warm-up left
  // there) there is no other cost to give, and no cost at all would be a free pass
  const miss = sideOf(misses.length ? misses : hits, rest, caches, kinds)
  const hit = hits.length ? sideOf(hits, rest, caches, kinds) : miss
  const ratio = hits.length ? cache.hitRatio : 0
  const cached = { calls: mix(hit.calls, miss.calls, ratio), after: mix(hit.after, miss.after, ratio) }
  if (!others.length) return { ...cached, cache: { part, hitRatio: ratio, hit, miss } }
  const other = sideOf(others, rest, caches, kinds)
  const share = others.length / samples.length
  return {
    calls: mix(other.calls, cached.calls, share),
    after: mix(other.after, cached.after, share),
    cache: { part, hitRatio: ratio, hit, miss, bypass: { share, side: other } },
  }
}

// One endpoint's costs: with caches, the hits and the misses apart and mixed by each cache's hit ratio.
function endpointCosts(e, caches, kinds) {
  const base = { endpoint: e.name, share: e.share, samples: e.samples.length, failed: e.samples.filter((s) => responseOf(s.trace).status >= 500).length }
  return { ...base, cache: null, ...sideOf(e.samples, e.caches, caches, kinds), met: metOf(e.samples) }
}

// What went wrong with one trace, as the judge reads it: the reader's error, or what the delivery answered
const messageOf = (trace) => {
  const said = trace.error || (trace.response && trace.response.error)
  return said ? said.message || said.errorMessage || String(said) : ''
}

// "POST /shifts {"places":500}" refused: which request it was and what came back. Why cut: a padded record is long
function refusal(send, status, body) {
  const short = (value) => { const text = JSON.stringify(value) ?? ''; return text.length > 120 ? `${text.slice(0, 117)}...` : text }
  return `your code refused a valid request: ${send.method} ${send.path}${send.body === undefined ? '' : ` with ${short(send.body)}`} answered ${status} ${short(body)}`
}

// The first sample request or delivery that did not work, as { reason, trace }, or null.
// Why any of them counts (also a 4xx, and a request that could not be sent): every sample request is valid, so one that
// is refused, crashes, passes a limit or never goes out did less work than a working one, and the costs measured from it
// would let the design under-state its own load (L-G14, L-G15).
function sampleFailure(steps, results, deliveries = []) {
  for (let i = 0; i < results.length; i++) {
    const { send, mark } = steps[i]
    if (!send) continue
    const name = mark ? mark.endpoint : `${send.method} ${send.path}`
    const { skipped, trace } = results[i]
    if (skipped) return { reason: `the sample request ${name} could not be sent: an earlier one did not answer with what it needs`, trace: null }
    const status = trace.response && trace.response.status_code
    // Why a range: no answer at all has no status, and that is a failure too
    if (trace.error || !(status >= 100 && status < 400)) {
      const said = messageOf(trace)
      // Why apart: every sample request is valid, so a 4xx is a wrong answer of the code and nothing about its size
      if (!trace.error && status >= 400 && status < 500) return { reason: refusal(send, status, trace.response.body), trace, refused: true }
      return { reason: `the sample request ${name} ${status ? `answered ${status}` : 'got no answer'}${said ? ` (${said})` : ''}`, trace }
    }
  }
  // Why the deliveries too: a worker or function that fails on the sample's messages looks cheap in the same way
  const bad = deliveries.find((d) => d.error || (d.response && d.response.outcome && d.response.outcome !== 'ok'))
  if (!bad) return null
  const said = messageOf(bad)
  return { reason: `${bad.hops[0].part} failed on the work of the sample requests${said ? ` (${said})` : ''}`, trace: bad }
}

// { runtime (PythonRuntime), setup (run_world's: files, parts, latency, frontdoor, limits), workload
// (workload.js buildWorkload), smallTableRows } -> { ok: true, costs, traces } or { ok: false, reason }.
// Why that default: generic.yaml's L-G14 holds the one threshold, and a caller without a problem's own reads it there
function measure({ runtime, setup, workload, smallTableRows = settingsFor(null, 'L-G14').small_table_rows }) {
  const steps = stepsFor(workload, setup.parts)
  const out = runtime.runTest({ ...setup, seed: workload.seed, meter: true, steps })
  if (!out.ok || out.stopped) {
    return { ok: false, reason: (out.stopped && out.stopped.message) || ((out.violations[0] || {}).message) || out.error || 'the design could not run' }
  }
  const kinds = Object.fromEntries(setup.parts.map((p) => [p.name, p.kind]))
  const run = collect(steps, out.steps, kinds)
  // Why per part: a named cloud database prices rows by its own rates
  const prices = Object.fromEntries(setup.parts.filter((p) => p.kind === 'sql-database').map((p) => [p.name, modelFor(p)]))
  // Why one function: the batch runs' traces must be counted as the sample's are
  const prepare = (traces) => {
    restate(traces, workload.standIn)
    priceSql(traces, kinds, prices)
  }
  prepare(run.traces)
  const endpoints = workload.endpoints.map((e) => {
    const samples = run.samples.get(e.name) || []
    return { ...e, samples, caches: cachesOf(samples) }
  }).filter((e) => e.samples.length)
  const specs = Object.fromEntries(setup.parts.map((p) => [p.name, p]))
  const nodeBytes = (setup.latency.cache || {}).node_usable_bytes
  const caches = allCacheFacts(endpoints, specs, workload, nodeBytes)
  // Why after the caches: what a cache holds is judged from the sample as it ran; only the calls behind the answer change
  // Why the deliveries only for consumers: a function that answers a request is not a queue reader
  const batches = applyBatches({ runtime, setup, workload, kinds, prepare }, run.readers, run.deliveries,
    new Map(endpoints.map((e) => [e.name, e.samples])), consumerCalls(run.deliveries, kinds))
  const [before = {}, after = before] = run.counts
  const costs = {
    version: 2,
    seed: workload.seed,
    estimate: true,
    records: workload.records,
    endpoints: endpoints.map((e) => endpointCosts(e, caches, kinds)),
    // Why per second: a timer's work does not depend on how many requests come
    background: perRequest(callsIn(run.background), run.seconds || 1, kinds).map(({ count, ...row }) => ({ ...row, perSecond: count })),
    caches,
    consumers: batches.consumers,
    // Why the batch runs' too: a reader may ask another query for several messages than for one
    queries: queries([...run.traces, ...batches.deliveries], tableRows(before, after, workload.records), smallTableRows, run.samples),
  }
  const failure = sampleFailure(steps, out.steps, [...run.deliveries, ...batches.deliveries])
  return { ok: true, costs, traces: [...run.traces, ...batches.deliveries], failure }
}

// Why remembered per test run (`ctx` is one suite run of one design, runner.js): L-G14 and the re-test (L-G15) read
// the same measurement, and the sample is sent only once.
const measured = new WeakMap()
function measureOnce(ctx, workload, options = {}) {
  if (!measured.has(ctx)) measured.set(ctx, measure({ runtime: ctx.runtime, setup: ctx.setup, workload, ...options }))
  return measured.get(ctx)
}

module.exports = { measure, measureOnce, sampleFailure }
