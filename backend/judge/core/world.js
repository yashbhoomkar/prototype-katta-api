'use strict'
// The fresh world of one scenario (JUDGE.md 5.3): empty stores, caches and topics, the clock at its start, the id seed reset.
// Built anew per scenario, so there is nothing to reset and nothing to forget. Created by engine.js.
const { Clock } = require('./clock')
const { IdGenerator } = require('./ids')
const { Store } = require('./stores')
const { CacheState } = require('./caches')
const { SdkError } = require('./errors')
const { createMock } = require('./mocks')
const { FIXED_SEED, TRACE_LIMIT, PART_TIMEOUT_MS } = require('./constants')

// the file a part's code is in, for a message: its entry file (`link_server/routes.py`), or `<name>.py` for a part that did not say
const fileOfPart = (part) => part.file || `${part.name}.py`

// everything a scenario can change (stores, caches, topics, clock, ids) in one object, so a new World is a full reset
class World {
  // parts: Map name -> { name, kind: service|store|cache|topic|schedule|external, store?, mode?, copies?, mock? }
  constructor(parts) {
    this.parts = parts
    this.clock = new Clock()
    this.ids = new IdGenerator(FIXED_SEED)
    this.stores = new Map()
    this.caches = new Map()
    this.topics = new Map() // name -> { delivery, ordered_by, mode, nextConsumer }
    this.externals = new Map()
    this.schedules = [] // { part, service, fn, every, next }
    this.handlers = new Map() // topic -> [{ service, fn }]
    this.functions = new Map() // service -> Set of the public function names its file defines
    this.pending = [] // published messages waiting for a deliver step: { topic, msg }
    this.duplicate = new Map() // topic -> how many more messages are delivered twice
    this.rr = new Map() // service -> how many calls it has had, for the round-robin over its copies
    this.loaded = new Set() // `${service}#${copy}` of every service copy whose file has finished loading
    // Why on the world: a scripted failure belongs to one scenario and must be gone when it ends, and a new World per scenario is how every other
    // piece of state is cleared (see the top of this file)
    this.failures = [] // scripted failures not used up yet: { part (a name, or "$cache" / "$store" until a call picks one), with, remaining }
    this.failureEvents = [] // every call that was made to fail, in order: { part, with, call, n, ms }
    this.counts = { sdkCalls: 0, byPart: {} }
    this.trace = []
    this.traceDropped = 0
    this.runs = [] // every profiled top-level run: { root, kind, part, fn, ok } (JUDGE.md 5.4)
    // mocks are made here, not loaded from Python: they are reviewed JavaScript (JUDGE.md 8.1)
    for (const p of parts.values()) if (p.kind === 'external') this.externals.set(p.name, createMock(p.mock || p.name, p.name))
  }

  // number of copies a service runs as: at least two, so state kept in a Python global is caught (JUDGE.md 5.3)
  copiesOf(service) {
    return Math.max(2, this.parts.get(service).copies || 2)
  }

  // which copy the next call would go to, without taking its turn (a refused call must not move the round robin)
  peekCopy(service) {
    return (this.rr.get(service) || 0) % this.copiesOf(service)
  }

  // Why tracked: a call made while a file is still being imported can name a service or a copy that has not finished loading
  markLoaded(service, copy) {
    this.loaded.add(`${service}#${copy}`)
  }

  markUnloaded(service) {
    for (const k of [...this.loaded]) if (k.startsWith(`${service}#`)) this.loaded.delete(k)
  }

  isLoaded(service, copy) {
    return this.loaded.has(`${service}#${copy}`)
  }

  // round robin: the n-th call of a service goes to copy n mod copies, the same order in every run (JUDGE.md 6)
  nextCopy(service) {
    const n = this.rr.get(service) || 0
    this.rr.set(service, n + 1)
    return n % this.copiesOf(service)
  }

  // Applies what a loaded file declared (tables, a Cache line, ...). Only the first copy of a service declares,
  // because every copy of one file declares the same thing.
  declare(part, loaded) {
    if (part.kind === 'store') {
      this.stores.set(part.name, new Store(part.name, part.store, loaded.tables))
    } else if (part.kind === 'cache') {
      if (loaded.caches.length !== 1) throw new SdkError('SchemaError', `${fileOfPart(part)} must have exactly one Cache(...) line (it has ${loaded.caches.length})`)
      this.caches.set(part.name, new CacheState(part.name, loaded.caches[0], this.clock))
    } else if (part.kind === 'topic') {
      if (loaded.topics.length !== 1) throw new SdkError('SchemaError', `${fileOfPart(part)} must have exactly one Topic(...) line (it has ${loaded.topics.length})`)
      this.topics.set(part.name, { ...loaded.topics[0], mode: part.mode || 'queue', nextConsumer: 0 })
    } else if (part.kind === 'schedule') {
      if (loaded.schedules.length !== 1) throw new SdkError('SchemaError', `${fileOfPart(part)} must have exactly one Every(...) line (it has ${loaded.schedules.length})`)
      const s = loaded.schedules[0]
      // Why checked here: a schedule that names a part that is not a service would crash the supervisor when it fires
      // (there are no copies to pick from); it is the reader's mistake, so it is a setup error naming their file
      const target = this.parts.get(s.service)
      if (!target || target.kind !== 'service') throw new SdkError('SchemaError', `${fileOfPart(part)}: Every(call=(${JSON.stringify(s.service)}, ...)) names ${target ? `a ${target.kind}, not a service` : 'a service that does not exist'}`)
      this.schedules.push({ part: part.name, service: s.service, fn: s.fn, every: s.every_seconds, next: this.clock.now() + s.every_seconds })
    } else if (part.kind === 'service') {
      this.functions.set(part.name, new Set(loaded.functions))
      for (const h of loaded.handlers) {
        const list = this.handlers.get(h.topic) || []
        if (!list.some((x) => x.service === part.name && x.fn === h.fn)) list.push({ service: part.name, fn: h.fn })
        this.handlers.set(h.topic, list)
      }
    }
  }

  // the services that define a function, in name order; a contract function must have exactly one (checked by the compile stage)
  servicesDefining(fn) {
    return [...this.functions].filter(([, fns]) => fns.has(fn)).map(([name]) => name).sort()
  }

  // consumers of a topic, in name order so the order never depends on the order files were loaded
  consumersOf(topic) {
    return [...(this.handlers.get(topic) || [])].sort((a, b) => (a.service < b.service ? -1 : a.service > b.service ? 1 : a.fn < b.fn ? -1 : 1))
  }

  count(part, op) {
    this.counts.sdkCalls += 1
    const by = this.counts.byPart[part] || (this.counts.byPart[part] = {})
    by[op] = (by[op] || 0) + 1
  }

  // what each function did, per call (JUDGE.md 5.4): the scale stage builds the profiles from this list
  record(event) {
    if (this.trace.length >= TRACE_LIMIT) this.traceDropped += 1
    else this.trace.push(event)
  }

  // What the files declared, as plain data, for the scale stage: which functions are handlers of which topic, which schedules fire how often, and each
  // cache's own settings (JUDGE.md 5.4, 5.5). Taken from a loaded world because only the loaded files know it (a name may be built by code).
  declared() {
    return {
      handlers: [...this.handlers].flatMap(([topic, list]) => list.map((h) => ({ topic, service: h.service, fn: h.fn }))),
      schedules: this.schedules.map((s) => ({ part: s.part, service: s.service, fn: s.fn, every: s.every })),
      caches: Object.fromEntries([...this.caches].map(([name, c]) => [name, { ttl: c.ttl, maxItems: c.maxItems }])),
      topics: Object.fromEntries([...this.topics].map(([name, t]) => [name, t.mode]))
    }
  }

  // The `fail` fault (JUDGE.md 5.3.1): the next `calls` calls to `part` fail. `$cache` and `$store` mean the first cache or store a call reaches, so one test fits
  // every design (the reader names their own parts); the name is fixed by the first call that uses it and stays.
  // Returns a text when the part is not one that can fail, else null.
  failNext({ part, with: how, calls }) {
    if (part !== '$cache' && part !== '$store') {
      const p = this.parts.get(part)
      if (!p || (p.kind !== 'store' && p.kind !== 'cache')) return `no store or cache called ${part}`
    }
    this.failures.push({ part, with: how, remaining: calls, used: 0 })
    return null
  }

  // Does this call to a store or a cache fail? kind is 'store' or 'cache'; call says what was asked, for the result ("cache.get").
  // Why the first scripted failure that fits: two `fail` steps for one part are used in the order they were written.
  takeFailure(name, kind, call) {
    for (const f of this.failures) {
      if (f.remaining <= 0) continue
      const wanted = f.part === '$cache' ? (kind === 'cache' ? name : null) : f.part === '$store' ? (kind === 'store' ? name : null) : f.part
      if (wanted !== name) continue
      f.part = name
      f.remaining -= 1
      f.used += 1
      // a timeout also costs the wait, a failure that is reported at once does not
      const ev = { part: name, with: f.with, call, n: f.used, ms: f.with === 'timeout' ? PART_TIMEOUT_MS[kind] : 0 }
      this.failureEvents.push(ev)
      return ev
    }
    return null
  }

  flushCaches() {
    for (const c of this.caches.values()) c.flush()
  }

  // a step that ended inside a transaction (a crash, a limit) must not leave half of one for the next step
  abortOpenTransactions() {
    for (const s of this.stores.values()) s.abortOpen()
  }
}

module.exports = { World }
