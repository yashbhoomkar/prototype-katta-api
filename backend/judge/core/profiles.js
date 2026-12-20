'use strict'
// Profiles (JUDGE.md 5.4): turns the correctness traces into the load each function puts on every part per call, and applies a cache's own settings to the hit ratio.
// Computed once per submission by scaleStage.js; pure functions, shared by the browser and the server.
const { SCAN_COST } = require('./constants')

// the key of a profiled class: a contract function is its name; a handler and a scheduled function are told apart by kind, because the same
// function may be both a contract function and a schedule's target, and each has its own rate and its own profile
const classKey = (kind, part, fn) => (kind === 'call' ? fn : `${kind}:${part}.${fn}`)

// "store.Table" -> "store", "svc.fn" -> "svc": a trace target names the part first (file names have no dot, so the first dot splits)
const partOf = (target) => {
  const i = target.indexOf('.')
  return i < 0 ? target : target.slice(0, i)
}

// the kind an event has for the scale stage; the other ops (db_open, tx, new_id, now, log) cost nothing the model knows
const EVENT_KIND = { call: 'call', db_read: 'read', db_write: 'write', cache_get: 'cget', cache_set: 'cset', cache_delete: 'cset', publish: 'publish', external: 'external' }

// Reads the traces of a list of scenario results into totals per class (JUDGE.md 5.4). Nothing is divided yet: totals add up across scenarios, and the
// profile is the total over the number of successful runs, so two scenarios weigh by their calls, not by themselves.
//   returns { classes: Map key -> raw, caches: Map name -> { gets, sets, minSetTtl, ... } }
const collect = (results) => {
  const classes = new Map()
  const caches = new Map()
  // one record per cache, made the first time a trace mentions it
  const cacheFact = (name) => {
    let f = caches.get(name)
    if (!f) caches.set(name, (f = { gets: 0, sets: 0, minSetTtl: null }))
    return f
  }
  for (const res of results) {
    if (!res || !res.trace || !res.runs) continue
    // Why a faulted run is left out entirely (its events too, which are found by the run): a part was made to fail in it, so what it did is not what the function costs
    const runs = res.runs.filter((r) => !r.faulted)
    const runOf = new Map(runs.map((r) => [r.root, r]))
    // the raw accumulator of each profiled run that succeeded, made on its first event (or at its end when it has none)
    const rawOf = new Map()
    const rawFor = (run) => {
      const key = classKey(run.kind, run.part, run.fn)
      let raw = classes.get(key)
      if (!raw) classes.set(key, (raw = { key, kind: run.kind, part: run.part, fn: run.fn, runs: 0, inv: new Map(), events: new Map(), cget: new Map() }))
      return raw
    }
    for (const run of runs) {
      if (!run.ok) continue
      const raw = rawFor(run)
      raw.runs += 1
      raw.inv.set(run.part, (raw.inv.get(run.part) || 0) + 1)
      rawOf.set(run.root, raw)
    }
    for (const ev of res.trace) {
      // events of a file's load (module-level SDK calls) belong to no profiled run and are not part of what a function costs
      if (!runOf.has(ev.root)) continue
      const kind = EVENT_KIND[ev.op]
      if (!kind) continue
      const target = partOf(ev.target)
      // cache facts count every traced access of a profiled run, successful or not: "some trace reads it and some trace fills it" (JUDGE.md 5.4)
      if (kind === 'cget') cacheFact(target).gets += 1
      else if (kind === 'cset') {
        const f = cacheFact(target)
        f.sets += 1
        // a fill of a "not found" does not set the cache's lifetime: a short ttl there must not scale the hit ratio of the main read path
        if (ev.op === 'cache_set' && !ev.negative && typeof ev.ttl === 'number' && (f.minSetTtl === null || ev.ttl < f.minSetTtl)) f.minSetTtl = ev.ttl
      }
      const raw = rawOf.get(ev.root)
      if (!raw) continue
      if (kind === 'call') {
        // Why a call to the part's own file is skipped: it is an ordinary function call inside one process (JUDGE.md 5.2 needs no arrow for it),
        // so it puts no request on any part; the work it does is already recorded against the part that does it
        if (target === ev.part) continue
        raw.inv.set(target, (raw.inv.get(target) || 0) + 1)
      }
      // a scan reads the whole table, so it weighs SCAN_COST reads (JUDGE.md 7.3)
      const weight = kind === 'read' && ev.access === 'scan' ? SCAN_COST : 1
      const behind = ev.behind || ''
      const k = `${ev.part}\u0000${kind}\u0000${target}\u0000${behind}`
      const have = raw.events.get(k)
      if (have) have.n += weight
      else raw.events.set(k, { stem: ev.part, t: kind, target, behind, n: weight })
      if (kind === 'cget') {
        let g = raw.cget.get(target)
        if (!g) raw.cget.set(target, (g = { gets: 0, misses: 0 }))
        g.gets += 1
        if (ev.hit === false) g.misses += 1
      }
    }
  }
  return { classes, caches }
}

// The per-run weights of a raw class (JUDGE.md 5.4), given the hit ratio each cache earns for it: hitFor(cacheName) -> 0..1.
// Every cache get is one cached read, whether it hit or missed in the test, so hits seen in a test never lower the profile; what a miss costs
// is learned from the store reads (and the cache fill) that followed a missed get, per miss, and charged on the share of gets that miss.
//   returns { events: [{ stem, t, target, w }], inv: Map stem -> invocations per run, runs }
const compile = (raw, hitFor) => {
  const runs = raw.runs
  const events = []
  for (const e of raw.events.values()) {
    let w = e.n / runs
    if (e.behind) {
      const g = raw.cget.get(e.behind)
      // events behind a miss exist only after a missed get, so misses > 0; the guard keeps a malformed trace from dividing by zero
      if (g && g.misses > 0) w = (e.n / g.misses) * (g.gets / runs) * (1 - hitFor(e.behind))
    }
    events.push({ stem: e.stem, t: e.t, target: e.target, w })
  }
  const inv = new Map()
  for (const [stem, n] of raw.inv) inv.set(stem, n / runs)
  return { events, inv, runs }
}

// how much one run of a class costs, as one number, only to tell which of two profiles is the more expensive (JUDGE.md 5.4: Submit keeps, for each
// function, the more expensive of the visible and the hidden one). Every event and every invocation weighs one unit, a scan 100; a miss is charged
// with the problem's own hit ratio for the function, so the comparison never depends on the reader's cache settings.
const costOf = (raw, h0) => {
  const c = compile(raw, () => h0)
  let sum = 0
  for (const e of c.events) sum += e.w
  for (const n of c.inv.values()) sum += n
  return sum
}

// Chooses, for each class, the visible or the hidden profile, whichever costs more per run (the visible one on a tie, and the only one there is
// when a class ran in one set of scenarios only). h0Of(key) is the problem's hit ratio of that class (0 for a handler or a schedule).
const chooseProfiles = (visible, hidden, h0Of) => {
  const out = new Map()
  for (const [key, v] of visible.classes) out.set(key, v)
  if (hidden) {
    for (const [key, h] of hidden.classes) {
      const v = out.get(key)
      if (!v || costOf(h, h0Of(key)) > costOf(v, h0Of(key))) out.set(key, h)
    }
  }
  return out
}

// Merges the cache facts of two sets of traces: a cache counts when some trace of any scenario reads it and some trace fills it (JUDGE.md 5.4)
const mergeCacheFacts = (a, b) => {
  const out = new Map()
  for (const src of [a, b]) {
    if (!src) continue
    for (const [name, f] of src) {
      const o = out.get(name) || { gets: 0, sets: 0, minSetTtl: null }
      o.gets += f.gets
      o.sets += f.sets
      if (f.minSetTtl !== null && (o.minSetTtl === null || f.minSetTtl < o.minSetTtl)) o.minSetTtl = f.minSetTtl
      out.set(name, o)
    }
  }
  return out
}

// The hit ratio a cache earns for each contract function that reads it, exactly as JUDGE.md 5.4 says:
//   the problem's hitRatio x min(1, max_items / the working sets of the functions sharing the cache) x min(1, ttl / the function's ttlFullSeconds),
//   where the TTL is the shortest of the file's ttl_seconds and every ttl= passed to set in any trace except a set that stores "not found" (it follows a missed get and a store read that found nothing); no TTL counts as 1, no max_items counts as 1.
//   A cache that no trace reads, or that no trace fills, earns nothing, and a function without a hitRatio treats every cached read as a miss.
// raws: Map key -> raw (the chosen profiles); functions: the judge file's contract functions; settings: name -> { ttl, maxItems } (declared by the files);
// facts: Map name -> cache facts. Returns hitOf(fnName, cacheName) -> 0..1, with every cache's factors worked out once.
const hitRatios = (raws, functions, settings, facts) => {
  const byName = new Map(functions.map((f) => [f.name, f]))
  // the working sets that share each cache: the contract functions whose profile reads it
  const sharing = new Map()
  for (const f of functions) {
    const raw = raws.get(f.name)
    if (!raw || f.workingSet === undefined) continue
    for (const cache of raw.cget.keys()) sharing.set(cache, (sharing.get(cache) || 0) + f.workingSet)
  }
  // per cache: the size factor, and the TTL it lives by; both are the cache's own, so they are worked out once per cache and not per function
  const per = new Map()
  // the factors of one cache, memoised: every function that goes through the cache needs them
  const cacheFactors = (cache) => {
    let p = per.get(cache)
    if (p) return p
    const fact = facts.get(cache)
    const s = settings[cache] || { ttl: null, maxItems: null }
    const counts = !!fact && fact.gets > 0 && fact.sets > 0
    const ttls = [s.ttl, fact ? fact.minSetTtl : null].filter((t) => t !== null && t !== undefined)
    p = { counts, ttl: ttls.length ? Math.min(...ttls) : null, size: s.maxItems === null || s.maxItems === undefined || !(sharing.get(cache) > 0) ? 1 : Math.min(1, s.maxItems / sharing.get(cache)) }
    per.set(cache, p)
    return p
  }
  return (fnName, cache) => {
    const f = byName.get(fnName)
    if (!f || f.hitRatio === undefined) return 0
    const p = cacheFactors(cache)
    if (!p.counts) return 0
    const ttlFactor = p.ttl === null ? 1 : Math.min(1, p.ttl / f.ttlFullSeconds)
    return f.hitRatio * p.size * ttlFactor
  }
}

module.exports = { classKey, collect, compile, costOf, chooseProfiles, mergeCacheFacts, hitRatios, partOf }
