// The meter (L10a; 23-LLD-JUDGE-PLAN.md sections 4 step 5 and 6): sends the problem's sample workload through the
// reader's own files once, reads the traces, and gives MeasuredCosts (schema/measured.schema.json): what each request
// makes each part do, the queries' plans, and the caches' hit ratios. The engine (L-G15) reads nothing else of a design.
'use strict'

const { summarize, perRequest, callsIn, mix, consumerCalls } = require('./costs')
const { hitRatio } = require('./hitRatio')
const { queries, tableRows } = require('./queryPlans')
const { settingsFor } = require('../load/genericTests')
const { responseOf } = require('../tests/steps')

// Why by kind, as data: how to drop what a part has cached, so a new caching kind is one line here
const DROP = Object.freeze({ cache: 'flush', cdn: 'purge' })
// Why these: the kinds whose reads can go through a whole table (L-G14)
const TABLE_KINDS = new Set(['sql-database', 'document-database', 'key-value-store'])
// Why: the root hop of a delivery that a timer started, not a request
const TIMER_KIND = 'scheduler'
// The workload's steps for one design: `drop` and `sizes` become actions on the parts it has.
function stepsFor(workload, parts) {
  const act = (pick) => ({ actions: parts.map(pick).filter(Boolean) })
  const drop = act((p) => DROP[p.kind] && { part: p.name, action: DROP[p.kind] })
  const sizes = act((p) => TABLE_KINDS.has(p.kind) && { part: p.name, action: 'sizes' })
  return workload.steps.map((s) => (s.drop ? drop : s.sizes ? sizes : s))
}

// A hop's cache facts when it was a read of a cache, else null. Why optional: a hop the timeline opened has none.
const cacheRead = (hop) => (hop.detail?.meter?.cache?.read ? hop.detail.meter.cache : null)

// The results of the run, sorted out: the measured requests by endpoint (each with the work done after its answer),
// the timer's work, every trace, and the two table counts.
function collect(steps, results, kinds) {
  const samples = new Map()
  const traces = []
  const background = []
  const deliveries = []
  const counts = []
  let current = null
  let elapsed = 0
  results.forEach((result, i) => {
    const step = steps[i]
    if (result.trace) {
      traces.push(result.trace)
      current = step.mark ? { trace: result.trace, after: [] } : null
      if (current) {
        if (!samples.has(step.mark.endpoint)) samples.set(step.mark.endpoint, [])
        samples.get(step.mark.endpoint).push(current)
      }
    } else if (result.deliveries) {
      elapsed += result.advance_ms
      for (const d of result.deliveries) {
        traces.push(d)
        deliveries.push(d)
        // Why all of the last window: no request is running, so whatever happens then was started by a timer
        if (step.timers || kinds[d.hops[0].part] === TIMER_KIND) background.push(d)
        else if (current) current.after.push(d)
      }
    } else if (result.results && step.actions.some((action) => action.action === 'sizes')) {
      counts.push(Object.fromEntries(step.actions.map((action, k) => [action.part, result.results[k]])))
    }
  })
  return { samples, traces, background, deliveries, counts, seconds: elapsed / 1000 }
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

// Why the first cache a request reads: the model prices one level of caching. A second level behind it is counted as
// it was on the sample's miss (all empty), which overstates the store's load. Claude's choice, owner to confirm.
function cacheOf(samples) {
  for (const s of samples) {
    const hop = s.trace.hops.find(cacheRead)
    if (hop) return hop.part
  }
  return null
}

// One cache's numbers from the traces and the design: what it was told, what an entry weighs, how often it is read.
function cacheFacts(part, spec, endpoints, workload, nodeBytes) {
  const hops = callsIn(endpoints.flatMap((e) => e.samples).flatMap((s) => [s.trace, ...s.after])).filter((h) => h.part === part)
  const facts = hops.map((h) => h.detail?.meter?.cache).filter(Boolean)
  // Why only fills of a miss path: an entry nothing writes after a miss is not there to hit
  const misses = endpoints.filter((e) => e.cache === part).map((e) => ({ ...e, missed: e.samples.filter((s) => hitOf(s, part) === false) }))
  const fills = misses.flatMap((e) => e.missed).flatMap((s) => fillsOf(s, part))
  const mean = (values) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null)
  const entryBytes = mean(fills.map((f) => f.entry_bytes).filter((v) => v !== null))
  const ttlMs = mean(fills.map((f) => f.ttl_ms).filter((v) => v !== null))
  const settings = facts[0]
  const sizes = spec.sizes || {}
  // Why times the shards: each holds its own part of the keys, up to maxmemory and never more than the node has
  const memoryBytes = settings.node_bound ? Math.min(settings.max_bytes || Infinity, nodeBytes) * (sizes.shards || sizes.nodes || 1) : null
  const readsPerSecond = misses.reduce((sum, e) => {
    const reads = callsIn(e.missed.map((s) => s.trace)).filter((h) => h.part === part && cacheRead(h)).length
    return sum + workload.peakRps * e.share * (e.missed.length ? reads / e.missed.length : 1)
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

// One endpoint's costs: with a cache, the hit and the miss apart and mixed by its hit ratio.
function endpointCosts(e, caches, kinds) {
  const base = { endpoint: e.name, share: e.share, samples: e.samples.length, failed: e.samples.filter((s) => responseOf(s.trace).status >= 500).length }
  const cache = caches.find((c) => c.part === e.cache)
  if (!cache) return { ...base, ...summarize(e.samples, kinds), cache: null }
  const miss = summarize(e.samples.filter((s) => hitOf(s, e.cache) !== true), kinds)
  const hits = e.samples.filter((s) => hitOf(s, e.cache) === true)
  // Why the miss when nothing hit: the cache held nothing, so there is no other cost to give
  const hit = hits.length ? summarize(hits, kinds) : miss
  const ratio = hits.length ? cache.hitRatio : 0
  return {
    ...base,
    calls: mix(hit.calls, miss.calls, ratio),
    after: mix(hit.after, miss.after, ratio),
    cache: { part: e.cache, hitRatio: ratio, hit, miss },
  }
}

// What went wrong with one trace, as the judge reads it: the reader's error, or what the delivery answered
const messageOf = (trace) => {
  const said = trace.error || (trace.response && trace.response.error)
  return said ? said.message || said.errorMessage || String(said) : ''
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
  const endpoints = workload.endpoints.map((e) => {
    const samples = run.samples.get(e.name) || []
    return { ...e, samples, cache: cacheOf(samples) }
  }).filter((e) => e.samples.length)
  const specs = Object.fromEntries(setup.parts.map((p) => [p.name, p]))
  const nodeBytes = (setup.latency.cache || {}).node_usable_bytes
  const caches = [...new Set(endpoints.map((e) => e.cache).filter(Boolean))].sort()
    .map((part) => cacheFacts(part, specs[part], endpoints, workload, nodeBytes))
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
    // Why the deliveries only: a function that answers a request is not a queue reader
    consumers: consumerCalls(run.deliveries, kinds),
    queries: queries(run.traces, tableRows(before, after, workload.records), smallTableRows),
  }
  return { ok: true, costs, traces: run.traces, failure: sampleFailure(steps, out.steps, run.deliveries) }
}

// Why remembered per test run (`ctx` is one suite run of one design, runner.js): L-G14 and the re-test (L-G15) read
// the same measurement, and the sample is sent only once.
const measured = new WeakMap()
function measureOnce(ctx, workload, options = {}) {
  if (!measured.has(ctx)) measured.set(ctx, measure({ runtime: ctx.runtime, setup: ctx.setup, workload, ...options }))
  return measured.get(ctx)
}

module.exports = { measure, measureOnce, sampleFailure }
