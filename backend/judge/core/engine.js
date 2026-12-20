'use strict'
// The supervisor side of the judge (JUDGE.md 6.1): it owns the world, the call stack, the counts and every check, and answers each message the worker's Python sends.
// Plain JavaScript with no Node-only APIs: in the browser it runs in the same Web Worker as Pyodide (JUDGE.md 6.2), on the server in the judge-runner's main thread.
//
// The protocol with Python is the "result or run-this" one of JUDGE.md 6.1: every message Python sends is answered
// with a result, an error, or "run function f of part X with these arguments". Python runs it and sends back
// "returned", and only then does the engine answer the original call. So the engine holds the stack of running
// parts itself: a message carries no caller (any caller field is ignored), and every wiring check, count and
// trace line uses the engine's stack. handle() is synchronous on purpose: on the server the worker is blocked in
// Atomics.wait while it runs.
const C = require('./constants')
const { SdkError } = require('./errors')
const { World } = require('./world')
const { clone, utf8Bytes, overBytes, utf8Prefix } = require('./values')

// order in which the files of a scenario are loaded: parts that other files talk to at import time come first
const LOAD_ORDER = { store: 0, cache: 1, topic: 2, schedule: 3, service: 4 }

// the ops Python may ask for; anything else is a broken protocol, never a call into JavaScript
const SDK_OPS = new Set(['call', 'db_open', 'db', 'tx', 'cache', 'publish', 'external', 'new_id', 'now', 'log'])

// the db operations that change data; the trace tells reads from writes for the scale stage (JUDGE.md 5.4)
// Why update_if is here: it is a compare-and-set, so it costs a store a write (and holds its fields in memory like update);
// counted as a read it would make a design that does all its work with update_if look free to the scale stage
const WRITES = new Set(['insert', 'put', 'update', 'update_if', 'delete'])

// the top-level runs the scale stage profiles (JUDGE.md 5.4): a contract function, a handler and a scheduled function; a file's load is not one
const PROFILED_KINDS = new Set(['call', 'handler', 'schedule'])

// Why checked: the line comes from the worker as data, and a forged message must not put anything but a file and a line into a hint
const cleanAt = (at) => (Array.isArray(at) && at.length === 2 && typeof at[0] === 'string' && at[0].length <= 80 && Number.isInteger(at[1]) && at[1] > 0 ? [at[0], at[1]] : null)

// the operations a cache has; any other op is counted as invalid and refused to the reader
const CACHE_OPS = new Set(['get', 'set', 'delete'])

// every answer to Python is one JSON text, so the worker has one format to parse
const reply = (obj) => JSON.stringify(obj)

// one Engine per run of scenarios (built by submission.js for a judge job and by try.js for a Try session); it owns the world, the stack and the counts
class Engine {
  // host: { call(method, payload) -> Promise<{ result, mem }> } (the Python side); parts: [{ name, kind, ... }]
  constructor({ host, parts, options = {} }) {
    this.host = host
    this.partList = parts
    if (host.attach) host.attach(this)
    this.parts = new Map(parts.map((p) => [p.name, { ...p }]))
    // Why one sorted list for loadAll and restartServices: a file may talk to another at import time, so the order
    // (kind, then name) must be the same at the start and after a restart, whatever order the parts were given in
    this.loadOrder = [...this.parts.values()].filter((p) => p.kind !== 'external').sort((a, b) => LOAD_ORDER[a.kind] - LOAD_ORDER[b.kind] || (a.name < b.name ? -1 : 1))
    this.options = {
      linesPerScenario: C.LINES_PER_SCENARIO,
      linesPerSubmission: C.LINES_PER_SUBMISSION,
      maxSdkCalls: C.MAX_SDK_CALLS,
      maxSdkCallsPerSubmission: C.MAX_SDK_CALLS_PER_SUBMISSION,
      maxCallDepth: C.MAX_CALL_DEPTH,
      supervisorMemoryBytes: C.SUPERVISOR_MEMORY_BYTES,
      maxBridgeMessageBytes: C.MAX_BRIDGE_MESSAGE_BYTES,
      // wiring check: (callerPart, targetPart, op) -> true, or a text saying why the call is not allowed (judge.js passes the canvas rules)
      allow: null,
      ...options
    }
    this.frames = [] // the call stack the engine itself keeps: [{ part, copy, fn, kind, awaitingReturn }]
    this.world = null
    this.rootId = 0
    this.totalSdkCalls = 0 // across scenarios, for the per-submission cap
    this.captureLog = false
    this.log = []
    this.logBytes = 0
    this.heldBytes = 0 // bytes of data stored on the supervisor side in this scenario (see holds)
    this.violations = [] // wiring rules broken at run time in this scenario (see recordViolation)
    this.violationKeys = new Set()
    this.resetStep()
  }

  // per-step flags: what stopped the step (a limit, a broken protocol) outranks whatever Python raised on its way out
  resetStep() {
    this.abort = null // { kind: 'sdk_calls' | 'protocol' | 'limit', ... }
    this.sawMemoryError = false
    this.internalError = this.internalError || null
  }

  // the first compile of a submission: restricted-Python checks and compilation happen once, in Python
  async begin(files, contract = {}) {
    await this.host.call('begin_submission', {
      seed: C.FIXED_SEED,
      linesPerScenario: this.options.linesPerScenario,
      linesPerSubmission: this.options.linesPerSubmission,
      types: contract.types || {},
      parts: this.partList.filter((p) => p.kind !== 'external').map((p) => ({ name: p.name, kind: p.kind, file: p.file }))
    })
    const { result } = await this.host.call('compile', { files })
    return result
  }

  // ---- messages from Python (synchronous) ----

  handle(body) {
    // Why before parsing: an oversized message (a 1 GB string in one insert) must be refused without being parsed and
    // copied again, or the one message could already be what the OOM killer ends the process for. Memory Limit Exceeded,
    // the same verdict the wasm cap gives, because it is the same kind of fault: the design holds too much. Measured in
    // bytes (a text of 3-byte characters is three times its .length), and also after a step has been stopped: a stopped
    // step still has Python sending, and each oversized message must be refused unparsed, not parsed because an abort is set.
    if (typeof body === 'string' && overBytes(body, this.options.maxBridgeMessageBytes)) {
      if (!this.abort) this.abort = { kind: 'mle' } // the first thing that stopped the step stays what stopped it
      return reply({ e: { cls: '_Abort' } })
    }
    let msg
    try {
      msg = JSON.parse(body)
    } catch (e) {
      return this.broken('the harness protocol was broken')
    }
    if (this.abort) return reply({ e: { cls: '_Abort' } })
    if (!msg || typeof msg !== 'object' || !this.frames.length) return this.broken('the harness protocol was broken')
    try {
      // the size is only worked out for the ops that keep data (see holds), the others do not use it
      if (msg.t === 'sdk' && SDK_OPS.has(msg.op)) return this.sdk(msg.op, msg.a || {}, this.holds(msg.op, msg.a || {}) ? utf8Bytes(body) : 0)
      if (msg.t === 'returned') return this.returned(msg)
    } catch (e) {
      // a bug in the harness or a malformed message: reported to the caller as an error and kept for the job result, never thrown into the transport
      this.internalError = this.internalError || String((e && e.stack) || e)
      return reply({ e: { cls: 'KattaError', msg: `internal harness error: ${e && e.message}` } })
    }
    return this.broken('the harness protocol was broken')
  }

  // "the harness protocol was broken" (JUDGE.md 6.1): a message out of order ends the scenario as a Runtime Error
  broken(why) {
    this.abort = { kind: 'protocol', message: why }
    return reply({ e: { cls: '_Abort' } })
  }

  // The stack's top is the caller. This is the whole point of the supervisor-held stack: the part that is
  // recorded is the one the supervisor started, never one the worker names.
  get caller() {
    return this.frames[this.frames.length - 1]
  }

  // Does this op leave the reader's data in the supervisor's memory? Only the ones that store: a db write, a cache set
  // and a publish. Reads, calls and the log (capped on its own) hold nothing new.
  holds(op, a) {
    return (op === 'db' && WRITES.has(a.op)) || (op === 'cache' && a.op === 'set') || op === 'publish'
  }

  sdk(op, a, size = 0) {
    // Why the byte length of the message as the measure: it is already serialised, so measuring is one pass, and it is an
    // honest size of what is about to be kept (a row, a cache value, a message). Counted before the op runs, so a
    // failed write (a duplicate key) is counted too: the message was still held while it was checked. It is the bytes
    // written and never goes down on delete or eviction, which keeps the count exact and cheap (JUDGE.md 5.3).
    if (this.holds(op, a)) {
      this.heldBytes += size
      if (this.heldBytes > this.options.supervisorMemoryBytes) {
        this.abort = { kind: 'mle' }
        return reply({ e: { cls: '_Abort' } })
      }
    }
    try {
      // Why before the op: a call that fails a check (a wiring error, a bad argument, a duplicate key) still cost the
      // supervisor a message, and a loop of them must hit the SDK cap like any other loop and not run on to the backstop.
      const ev = this.begin_op(op, a)
      return reply(this[`op_${op}`](a, ev))
    } catch (e) {
      if (e instanceof SdkError) return reply({ e: { cls: e.cls, msg: e.message, ...e.extra } })
      throw e
    }
  }

  // wiring: JUDGE.md 5.2 is checked here for calls found at run time (judge.js supplies the canvas rules through options.allow)
  checkArrow(target, op) {
    if (!this.options.allow) return
    const verdict = this.options.allow(this.caller.part, target, op)
    if (verdict === true) return
    this.recordViolation(this.caller.part, target, op, verdict)
    throw new SdkError('WiringError', `${this.caller.part} cannot ${op} ${target}: ${verdict || 'no arrow'}`, { target, op })
  }

  // Why the breach is kept as well as raised: the call raises WiringError into the reader's code, which can catch it and
  // carry on, and a design that breaks the wiring must not pass because it hid the error. The judge reads this list when the
  // scenario ends (JUDGE.md 5.2). At most 50, one per (from, to, op), so a loop of bad calls cannot grow it.
  recordViolation(from, to, op, reason) {
    const key = `${from}>${to}:${op}`
    if (this.violationKeys.has(key) || this.violations.length >= 50) return
    this.violationKeys.add(key)
    this.violations.push({ from, to, op, reason: typeof reason === 'string' ? reason : 'no arrow' })
  }

  // The two wiring rules that are not calls but declarations made while a file loads: `@on(topic)` needs an arrow from the
  // topic to the service, and a schedule needs one from its scheduler to the service it runs. Static checking sees the literal
  // ones; this covers a name the code builds (JUDGE.md 5.2).
  checkDeclarations(part, loaded) {
    const allow = this.options.allow
    if (!allow || !loaded) return
    if (part.kind === 'service') {
      for (const h of loaded.handlers || []) {
        const verdict = allow(h.topic, part.name, 'on')
        if (verdict !== true) this.recordViolation(h.topic, part.name, 'on', verdict)
      }
    } else if (part.kind === 'schedule') {
      for (const sc of loaded.schedules || []) {
        const verdict = allow(part.name, sc.service, 'schedule')
        if (verdict !== true) this.recordViolation(part.name, sc.service, 'schedule', verdict)
      }
    }
  }

  // Counts one SDK call for the part that made it, and stops the step when a cap is passed: 10,000 calls a scenario
  // (JUDGE.md 5.3) and a cap for the whole submission (see MAX_SDK_CALLS_PER_SUBMISSION)
  countCall(op) {
    const w = this.world
    w.count(this.caller.part, op)
    this.totalSdkCalls += 1
    if (w.counts.sdkCalls > this.options.maxSdkCalls) this.stop('sdk_calls', 'scenario')
    else if (this.totalSdkCalls > this.options.maxSdkCallsPerSubmission) this.stop('sdk_calls', 'submission')
  }

  stop(kind, limit) {
    this.abort = { kind, limit }
    throw new SdkError('_Abort', 'stopped')
  }

  // counts and the trace (JUDGE.md 5.4: what each function actually did). Returns the trace event, so an op can add
  // what it only learns by running (a cache hit, a table's access path) to the event it already started.
  tally(op, target, detail = {}) {
    const ev = { root: this.rootId, part: this.caller.part, fn: this.caller.fn, op, target, ...detail }
    // Why only store reads and cache fills: JUDGE.md 5.4 learns what a miss costs from the store reads that follow it (and the set that
    // fills the cache), so the scale stage charges them only on the share of calls that miss; any other work after a miss stays unconditional
    if (this.caller.miss && (op === 'db_read' || op === 'cache_set')) ev.behind = this.caller.miss
    this.world.record(ev)
    this.countCall(op)
    return ev
  }

  // Counts and traces one bridge op before it is looked at. Why it names the op from the raw arguments: the checks
  // that can throw (an unknown part, a wiring error, a bad row) run after this, so nothing here may throw either;
  // String() keeps a malformed message a plain label, never a TypeError.
  begin_op(op, a) {
    const x = a !== null && typeof a === 'object' ? a : {}
    switch (op) {
      case 'call':
        return this.tally('call', `${x.svc}.${x.fn}`)
      case 'db_open':
        return this.tally('db_open', String(x.store))
      case 'db': {
        const detail = { dbOp: String(x.op) }
        // Why only for find and find_one: the review hint for a full scan (JUDGE.md 5.6) names the table, the fields searched and the line of the call
        if (x.op === 'find' || x.op === 'find_one') {
          const eq = Array.isArray(x.args) ? x.args[0] : null
          if (eq !== null && typeof eq === 'object' && !Array.isArray(eq)) detail.fields = Object.keys(eq).slice(0, 8)
          const at = cleanAt(x.at)
          if (at) detail.at = at
        }
        return this.tally(`db_${WRITES.has(x.op) ? 'write' : 'read'}`, `${x.store}.${x.table}`, detail)
      }
      case 'tx':
        return this.tally('tx', String(x.store), { action: String(x.action) })
      case 'cache':
        // an op that is not get, set or delete is counted under one label, so a forged message cannot make endless op names
        return this.tally(CACHE_OPS.has(x.op) ? `cache_${x.op}` : 'cache_invalid', String(x.name))
      case 'publish':
        return this.tally('publish', String(x.topic))
      case 'external':
        return this.tally('external', `${x.name}.${x.fn}`)
      default:
        return this.tally(op, null) // new_id, now, log
    }
  }

  // Why here, after the wiring check: a call that breaks the wiring is still a wiring error, and only a call that would have reached the part can fail on the way.
  // The failing call never reaches the part (nothing is stored, nothing is read), and what the reader's code sees is the exception a client library raises.
  failIfScripted(p, call, ev) {
    const hit = this.world.takeFailure(p.name, p.kind, call)
    if (!hit) return
    ev.fault = hit.with
    if (hit.ms) ev.ms = hit.ms
    if (hit.with === 'timeout') throw new SdkError('Timeout', `${p.name} did not answer within ${hit.ms} ms (${call})`)
    throw new SdkError('Unavailable', `${p.name} is unavailable (${call})`)
  }

  part(name, kind) {
    const p = this.parts.get(String(name))
    if (!p || p.kind !== kind) throw new SdkError('AttributeError', `there is no ${kind} called '${name}'`)
    return p
  }

  op_call({ svc, fn, args }, ev) {
    const p = this.part(svc, 'service')
    if (!Array.isArray(args)) throw new Error('args must be a list')
    this.checkArrow(p.name, 'call')
    // Why checked: a file can call another service while it is being imported, before that service (or the copy the
    // round robin picks) has been loaded. It is the reader's ordering mistake, so it reaches them as their own error;
    // without the check the missing function table was a TypeError, reported as a bug in the judge.
    const functions = this.world.functions.get(p.name)
    if (!functions || !this.world.isLoaded(p.name, this.world.peekCopy(p.name))) throw new SdkError('KattaError', `service ${svc} is not loaded yet`)
    if (!functions.has(fn)) throw new SdkError('AttributeError', `service '${svc}' has no function '${fn}'`)
    // call depth 20 (JUDGE.md 5.3): the depth is the number of running frames
    if (this.frames.length >= this.options.maxCallDepth) throw new SdkError('CallDepthError', `call depth ${this.options.maxCallDepth} exceeded`)
    const copy = this.world.nextCopy(p.name)
    // Why the frame inherits the caller's miss: a miss followed by `call("loader", "load")` that reads the store is still a miss costing reads (JUDGE.md 5.4);
    // Why it keeps the trace event: what the callee returns is told to the event, for the "could be a publish" hint (JUDGE.md 5.6)
    this.frames.push({ part: p.name, copy, fn, kind: 'call', awaitingReturn: true, miss: this.caller.miss, ev })
    return { run: this.forPython({ kind: 'call', part: p.name, copy, fn, args }) }
  }

  // Why the engine, not Python, turns a contract name into the function that serves it: the compile stage (endpoints.js) decided which function
  // serves create_link, so the run uses that answer and every frame, trace entry and profile keeps the contract name. options.routes is
  // part name -> Map contract name -> { py, names }, for the functions served by a route; anything else is called by its own name.
  routeOf(part, fn) {
    const routes = this.options.routes && this.options.routes.get(part)
    return (routes && routes.get(fn)) || null
  }

  // the run as Python is asked to do it: the route's function (called by parameter name, so its parameters may be in any order)
  forPython(run) {
    const r = run.kind === 'call' ? this.routeOf(run.part, run.fn) : null
    return r ? { ...run, fn: r.py, names: r.names } : run
  }

  // what a loaded service defines, as the world records it: its own public functions, and the contract names its routes serve
  withRoutes(part, loaded) {
    const routes = this.options.routes && this.options.routes.get(part.name)
    return routes ? { ...loaded, functions: [...new Set([...loaded.functions, ...routes.keys()])] } : loaded
  }

  // Python finished a function the engine told it to run; the engine now answers the call that asked for it
  returned(msg) {
    const frame = this.caller
    if (this.frames.length < 2 || !frame.awaitingReturn) return this.broken('the harness protocol was broken')
    this.frames.pop()
    // Why: whether a called function gave anything back (a value, nothing, or an error) is what tells a call nobody waits for from one that is awaited
    if (frame.ev) frame.ev.ret = msg.limit ? 'stopped' : msg.ok ? (msg.value === undefined || msg.value === null ? 'none' : 'value') : 'error'
    if (msg.limit) {
      this.abort = { kind: 'limit', limit: msg.limit }
      return reply({ e: { cls: '_Abort' } })
    }
    if (msg.ok) return reply({ r: msg.value === undefined ? null : msg.value })
    const err = msg.error || {}
    if (err.type === 'MemoryError') this.sawMemoryError = true
    // an HTTPException is a UserError that also has a status; only a whole number is taken as one (the message comes from Python)
    if (err.kind === 'user') return reply({ e: { cls: Number.isInteger(err.status) ? 'HTTPException' : 'UserError', msg: err.message, code: err.code, status: err.status } })
    // any other exception reaches the caller as a RemoteError that keeps the callee's type, message and frames
    return reply({ e: { cls: 'RemoteError', msg: err.message, type: err.type, traceback: err.traceback || [] } })
  }

  op_db_open({ store }) {
    const p = this.part(store, 'store')
    this.checkArrow(p.name, 'db')
    const s = this.world.stores.get(p.name)
    // what Python needs to build its table proxies: the family decides which methods exist there too
    return { r: { kind: s.kind, family: s.family, tables: Object.fromEntries([...s.tables].map(([n, t]) => [n, t.def])) } }
  }

  op_db({ store, table, op, args }, ev) {
    const p = this.part(store, 'store')
    this.checkArrow(p.name, 'db')
    const s = this.world.stores.get(p.name)
    if (!Array.isArray(args)) throw new Error('args must be a list')
    s.checkOp(op)
    const t = s.table(table)
    this.failIfScripted(p, `db.${table}.${op}`, ev)
    // the writing frame is told to the store so an undo log only holds the writes of the frame that opened the transaction
    const out = s.as(this.caller, () => t[op](...args))
    ev.access = out.access // known only after the lookup ran
    // Why remembered per frame: the profile must tell a cache fill of a "not found" (the store read just before it found nothing) from a fill of a real row,
    // because the model takes the cache's lifetime from the real fills (JUDGE.md 5.4). A write ends the window: what is cached after one is what was written
    const v = out.value
    this.caller.emptyRead = !WRITES.has(op) && (v === null || v === undefined || (Array.isArray(v) && v.length === 0))
    return { r: out.value }
  }

  op_tx({ store, action }, ev) {
    const p = this.part(store, 'store')
    this.checkArrow(p.name, 'db')
    const s = this.world.stores.get(p.name)
    // a transaction belongs to the frame that began it (see Store.as): its commit and rollback find it by that frame
    // Why only the beginning can fail: a client that cannot reach the store cannot start a transaction; one that has started it must be able to end it
    if (action === 'begin') this.failIfScripted(p, 'db.transaction', ev)
    if (action === 'begin') s.begin(this.caller)
    else if (action === 'commit') s.commit(this.caller)
    else if (action === 'rollback') s.rollback(this.caller)
    else throw new Error('bad transaction action')
    return { r: null }
  }

  op_cache({ name, op, key, value, ttl }, ev) {
    const p = this.part(name, 'cache')
    this.checkArrow(p.name, 'cache')
    const c = this.world.caches.get(p.name)
    if (CACHE_OPS.has(op)) this.failIfScripted(p, `cache.${op}`, ev)
    if (op === 'get') {
      const out = c.get(key)
      ev.hit = out.hit
      // Why the latest get decides: the store reads after a miss are its cost until the code asks a cache again (a hit ends the window too)
      this.caller.miss = out.hit ? null : p.name
      this.caller.emptyRead = false // a new lookup starts a new window
      return { r: out.value }
    }
    if (op === 'set') {
      c.set(key, value, ttl)
      ev.ttl = ttl ?? null
      // Why a fill is called negative: it follows a missed get and a store read that found nothing, so it stores "not found". Its ttl says how long a
      // miss is remembered, not how long a link lives, so the hit-ratio model leaves it out (JUDGE.md 5.4)
      if (this.caller.miss && this.caller.emptyRead) ev.negative = true
      return { r: null }
    }
    if (op === 'delete') {
      return { r: c.delete(key) }
    }
    throw new SdkError('AttributeError', `a cache has get, set and delete, not '${op}'`)
  }

  op_publish({ topic, msg }) {
    const p = this.part(topic, 'topic')
    this.checkArrow(p.name, 'publish')
    this.world.pending.push({ topic: p.name, msg: clone(msg) })
    return { r: null }
  }

  op_external({ name, fn, args }) {
    const p = this.part(name, 'external')
    this.checkArrow(p.name, 'external')
    return { r: this.world.externals.get(p.name).call(fn, args) }
  }

  op_new_id() {
    return { r: this.world.ids.next() }
  }

  op_now() {
    return { r: this.world.clock.now() }
  }

  op_log({ text }) {
    // log() is shown for visible tests only and at most 64 KB a run (JUDGE.md 4); hidden tests drop it
    if (this.captureLog && typeof text === 'string' && this.logBytes < C.LOG_LIMIT_BYTES) {
      // Why bytes: the 64 KB cap is on what is shown, and 3-byte characters would otherwise let a log through at three times the cap
      const room = C.LOG_LIMIT_BYTES - this.logBytes
      const kept = overBytes(text, room) ? utf8Prefix(text, room) : { text, bytes: utf8Bytes(text) }
      this.log.push(kept.text)
      this.logBytes += kept.bytes
    }
    return { r: null }
  }

  // ---- running Python (asynchronous: on the server the worker answers by message) ----

  // Runs one top-level function ("run this") and classifies how it ended. kind says what stopped it, if anything:
  // ok, user_error, error, tle, mle, protocol (the others, timeout and crash, are thrown by the host).
  async runTop(run, frame = {}) {
    const failuresBefore = this.world ? this.world.failureEvents.length : 0
    const out = await this.runTopInner(run, frame)
    // Why recorded here: the trace holds events by root id, and the profile of a function (JUDGE.md 5.4) averages over its successful runs,
    // so each top-level run must say which function it was and whether it succeeded
    // Why `faulted`: a run in which a part was made to fail does something else than an ordinary run (a fallback read, a retry), so the profile of what a function costs leaves it out
    if (this.world && PROFILED_KINDS.has(run.kind)) this.world.runs.push({ root: this.rootId, kind: run.kind, part: run.part, fn: run.fn, ok: out.kind === 'ok', ...(this.world.failureEvents.length > failuresBefore && { faulted: true }) })
    return out
  }

  async runTopInner(run, frame) {
    this.frames = [{ part: run.part, copy: run.copy, fn: run.fn, kind: frame.kind || run.kind, top: true, miss: null }]
    this.rootId += 1
    this.resetStep()
    let answer
    try {
      answer = await this.host.call('run', { run: this.forPython(run) })
    } finally {
      this.frames = []
      if (this.world) this.world.abortOpenTransactions()
    }
    const res = answer.result
    const mem = answer.mem || null
    // memory first: the worker's JavaScript measured it, whatever the Python code did or caught (JUDGE.md 6.1)
    const memoryOver = mem && (mem.oom || mem.highWater > C.MEMORY_LIMIT_BYTES)
    if (res.harnessError) throw new Error(`harness failure: ${res.harnessError}`)
    // the supervisor's own data budget (holds) is the same verdict: the design keeps too much, whatever the worker measured
    if (memoryOver || (this.abort && this.abort.kind === 'mle') || this.sawMemoryError || (res.error && res.error.type === 'MemoryError')) return { kind: 'mle', mem, lines: res.lines }
    if (this.abort && this.abort.kind === 'protocol') return { kind: 'protocol', message: this.abort.message, lines: res.lines }
    if (this.abort && this.abort.kind === 'sdk_calls') return { kind: 'tle', limit: this.abort.limit === 'submission' ? 'submission' : 'sdk_calls', lines: res.lines }
    if (res.limit) return { kind: 'tle', limit: res.limit, lines: res.lines }
    if (this.abort && this.abort.kind === 'limit') return { kind: 'tle', limit: this.abort.limit, lines: res.lines }
    if (res.ok) return { kind: 'ok', value: res.value, lines: res.lines, mem }
    if (res.error && res.error.kind === 'user') return { kind: 'user_error', error: res.error, lines: res.lines, mem }
    return { kind: 'error', error: res.error, lines: res.lines, mem }
  }

  // Loads one copy of a part's file. Stores, caches, topics and schedules are loaded once; a service once per copy.
  async loadPart(part, copy) {
    this.world.currentLoad = part.name
    const out = await this.runTop({ kind: 'load', part: part.name, part_kind: part.kind, copy })
    if (out.kind === 'ok') this.world.markLoaded(part.name, copy)
    if (out.kind === 'ok' && copy === 0) {
      this.checkDeclarations(part, out.value)
      try {
        this.world.declare(part, this.withRoutes(part, out.value))
      } catch (e) {
        if (!(e instanceof SdkError)) throw e
        return { kind: 'error', error: { kind: 'exception', type: e.cls, message: e.message, traceback: [] } }
      }
    }
    return out
  }

  // Why a list that can leave parts out: a partial run (core/partial.js) does not load a file that no written code uses, so a half-made part
  // (a schedule still on its template) cannot fail every test. options.skip is a Set the judge fills once the files are compiled, like options.routes.
  toLoad() {
    const skip = this.options.skip
    return skip ? this.loadOrder.filter((p) => !skip.has(p.name)) : this.loadOrder
  }

  // Loads every file of a fresh world; returns null when all loaded, else the failing result
  async loadAll() {
    for (const part of this.toLoad()) {
      const copies = part.kind === 'service' ? this.world.copiesOf(part.name) : 1
      for (let copy = 0; copy < copies; copy++) {
        const out = await this.loadPart(part, copy)
        if (out.kind !== 'ok') return { part: part.name, copy, out }
      }
    }
    return null
  }

  // a fresh world for a scenario (JUDGE.md 5.3); Python drops every reader module and resets ids, counters and random
  async freshWorld(capture) {
    this.world = new World(this.parts)
    this.captureLog = capture
    this.log = []
    this.logBytes = 0
    this.heldBytes = 0 // the budget is per scenario: each one starts from a new world
    this.violations = []
    this.violationKeys = new Set()
    this.abort = null
    this.sawMemoryError = false
    await this.host.call('begin_scenario', {})
  }

  // "restart_services": every service module is loaded again, so module globals are gone; stores and caches stay
  async restartServices() {
    const services = this.toLoad().filter((p) => p.kind === 'service')
    await this.host.call('unload', { parts: services.map((p) => p.name) })
    for (const p of services) this.world.markUnloaded(p.name)
    for (const p of services) {
      for (let copy = 0; copy < this.world.copiesOf(p.name); copy++) {
        const out = await this.loadPart(p, copy)
        if (out.kind !== 'ok') return out
      }
    }
    return { kind: 'ok' }
  }
}

module.exports = { Engine }
