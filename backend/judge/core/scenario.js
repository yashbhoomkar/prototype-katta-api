'use strict'
// The scenario runner (JUDGE.md 5.3.1): runs a test's steps (call, deliver, advance, fault, expect...) and returns what happened as data.
// Also checks the `expect` steps and the declared return types. Used by submission.js (Run and Submit) and try.js; turning results into a verdict is verdict.js.
const C = require('./constants')
const { parseDuration } = require('./clock')
const { clone } = require('./values')
const { compare, isTypeWord } = require('./expect')
const { mismatch } = require('./types')
const { stepKind } = require('./steps')

// "$o1.id" in a step's arguments means the field id of the result remembered as o1 (JUDGE.md 5.3 example)
const REF = /^\$([A-Za-z_][A-Za-z0-9_]*)((?:\.[A-Za-z0-9_]+|\[\d+\])*)$/

// What a call remembered as `as` is when the test accepted "an error or a result" and the call failed: any field of it matches anything, so a later `$name.field`
// is checked when there was a result and cannot fail the test when there was none
const NO_RESULT = Object.freeze({ noResult: true })

// resolves a `$name.path` reference to a value remembered earlier in the scenario; an unknown name is a bug in the test, so it throws
const lookup = (vars, text) => {
  const m = REF.exec(text)
  if (!m) return { found: false }
  if (!Object.prototype.hasOwnProperty.call(vars, m[1])) throw new Error(`step refers to ${text} but nothing was remembered as ${m[1]}`)
  let v = vars[m[1]]
  for (const part of m[2].match(/\.[A-Za-z0-9_]+|\[\d+\]/g) || []) {
    if (v === NO_RESULT) return { found: true, value: '$any' }
    const key = part[0] === '.' ? part.slice(1) : Number(part.slice(1, -1))
    v = v === null || v === undefined ? undefined : v[key]
  }
  return { found: true, value: v === undefined ? null : v }
}

// replaces every "$name.path" string inside a value by what was remembered under that name
const resolveRefs = (value, vars) => {
  if (typeof value === 'string') {
    const hit = lookup(vars, value)
    return hit.found ? clone(hit.value) : value
  }
  if (Array.isArray(value)) return value.map((v) => resolveRefs(v, vars))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveRefs(v, vars)]))
  return value
}

// Like resolveRefs, for what an `expect` is compared with: a type word ("$str") stays as it is, because it is not the name
// of a remembered result (see expect.js)
const resolveExpected = (value, vars) => {
  if (isTypeWord(value)) return value
  if (typeof value === 'string') return resolveRefs(value, vars)
  if (Array.isArray(value)) return value.map((v) => resolveExpected(v, vars))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveExpected(v, vars)]))
  return value
}

// the structured form of a failed run, shared by every step type
const failure = (out) => {
  if (out.kind === 'user_error') return { kind: 'user', code: out.error.code, message: out.error.message, ...(Number.isInteger(out.error.status) && { status: out.error.status }) }
  if (out.kind === 'error') return { kind: 'exception', ...out.error }
  return { kind: out.kind, limit: out.limit, message: out.message }
}

// Why a note of a background UserError: a handler or a schedule has no caller to hand a UserError to, so it is an
// expected failure of that run and not the end of the step; it is recorded and the step goes on
// how a raised error is told to the reader: an HTTPException with its status, a UserError with its code
const raised = (error) => (error.status === undefined ? `UserError(${JSON.stringify(error.code)})` : `HTTPException(${error.status}, ${JSON.stringify(error.code)})`)

// what is recorded of an expected failure of a call, so a later step can still see its code and message
const userErrorNote = (out, what) => ({ ...what, code: out.error.code, message: out.error.message })

// how a failed run ends the scenario: a UserError is an answer the test can expect; everything else ends it
const FATAL = { error: 'runtime_error', tle: 'tle', mle: 'mle', protocol: 'protocol' }

// A wrong answer ends the scenario like any other failure (the first one is what the reader needs to see); `error`
// carries what was expected and what came back (JUDGE.md 7.2 shows these for visible tests only)
const wrongAnswer = (error) => ({ ok: false, fatal: 'wrong_answer', error: { kind: 'mismatch', ...error } })

// What a failed call is called in a message: "link_cache timed out on cache.get" (the part, how it failed, and which call)
const faultText = (ev) => `${ev.part} ${ev.with === 'timeout' ? 'timed out' : 'was unavailable'} on ${ev.call}`

// The request as a client would write it, when the problem lists a route for the function: "GET /links/abc". A path parameter is filled from the
// argument of the same name; null when the function has no route.
const requestOf = (step, args) => {
  const http = step.http
  if (!http || !http.method || !http.path) return null
  const names = step.names || []
  const label = http.path.replace(/\{(\w+)\}/g, (m, name) => (names.includes(name) && names.indexOf(name) < args.length ? encodeURIComponent(String(args[names.indexOf(name)])) : m))
  return { label: `${http.method} ${label}`, status: http.status }
}

// runs the steps of one scenario against an engine and returns what happened as data; the verdict is built elsewhere
class ScenarioRunner {
  // options.types: the problem's record types (judge file `types`), for the declared return type of contract functions
  constructor(engine, { types = null } = {}) {
    this.engine = engine
    this.types = types
    this.handlers = {
      call: (s, ctx) => this.stepCall(s, ctx),
      deliver: (s, ctx) => this.stepDeliver(s, ctx),
      advance: (s, ctx) => this.stepAdvance(s, ctx),
      fault: (s, ctx) => this.stepFault(s, ctx),
      expect: (s, ctx) => this.stepExpect(s, ctx),
      expect_external: (s, ctx) => this.stepExpectExternal(s, ctx),
      expect_query: (s, ctx) => this.stepExpectQuery(s, ctx)
    }
  }

  // Runs one scenario in a fresh world. The result carries everything the later stages need and nothing else.
  async run(scenario) {
    const e = this.engine
    await e.freshWorld(!scenario.hidden)
    const linesBefore = (await e.host.call('lines', {})).result.lines
    const result = { id: scenario.id, hidden: !!scenario.hidden, status: 'completed', steps: [], vars: {} }
    const ctx = { vars: result.vars, last: null, result }
    const failed = await e.loadAll()
    if (failed) {
      result.status = FATAL[failed.out.kind] || 'setup_error'
      if (failed.out.kind === 'error' || failed.out.kind === 'user_error') result.status = 'setup_error'
      result.failedStep = null
      result.error = { ...failure(failed.out), part: failed.part, copy: failed.copy, during: 'load' }
    } else {
      for (let i = 0; i < (scenario.steps || []).length; i++) {
        const step = scenario.steps[i]
        // the validator's rule (steps.js), so an `expect_query` is run as one even though it carries an `expect` too
        const type = stepKind(step).kind || Object.keys(step)[0]
        const handler = this.handlers[type]
        ctx.nextStep = scenario.steps[i + 1]
        let out
        // Why checked before the next step: a call that ends in a UserError is an answer the test must say it expects
        // (`expect {error: ...}`); a test that goes on without looking at it is not checking what it thinks it is
        const unchecked = this.uncheckedError(ctx)
        if (unchecked && type !== 'expect') {
          out = unchecked
          this.noteFaults(out, step, type, ctx, null)
        } else if (!handler) out = { ok: false, fatal: 'harness', error: { kind: 'harness', message: `unknown step ${JSON.stringify(type)}` } }
        else {
          const failuresBefore = e.world.failureEvents.length
          out = await handler(step, ctx)
          this.noteFaults(out, step, type, ctx, failuresBefore)
        }
        const rec = { i, type, ...out }
        delete rec.fatal
        result.steps.push(rec)
        if (out.fatal) {
          result.status = out.fatal
          result.failedStep = i
          result.error = out.error
          break
        }
      }
    }
    if (result.status === 'completed') {
      const unchecked = this.uncheckedError(ctx)
      if (unchecked) {
        result.status = unchecked.fatal
        result.failedStep = result.steps.length - 1
        result.error = unchecked.error
      }
    }
    result.violations = e.violations
    result.lines = (await e.host.call('lines', {})).result.lines - linesBefore
    result.counts = e.world.counts
    result.trace = e.world.trace
    result.traceDropped = e.world.traceDropped
    result.runs = e.world.runs
    result.declared = e.world.declared()
    result.externalCalls = Object.fromEntries([...e.world.externals].map(([n, m]) => [n, m.calls]))
    result.pending = e.world.pending.length
    result.log = e.log
    return result
  }

  // Why the step result says it: when a part was made to fail during a step (the `fail` fault, JUDGE.md 5.3.1), the reader must be told which call of which part
  // it was, and a wrong answer after it must say it came with that failure. `fault` is the first call that failed in the step; `timeMs` is the wait
  // that timeouts added to it; `request` is the request in the problem's own words, for the message of an uncaught exception.
  noteFaults(out, step, type, ctx, before) {
    // before is null when the step did not run (the test left an error unchecked): nothing new failed, and the call before it is still the one to name
    const events = before === null ? [] : this.engine.world.failureEvents.slice(before)
    const asksOne = before !== null && (type === 'call' || type === 'expect_query')
    if (events.length) {
      const first = events[0]
      out.fault = { part: first.part, with: first.with, call: first.call, n: first.n }
      const ms = events.reduce((sum, ev) => sum + ev.ms, 0)
      if (ms) out.timeMs = ms
      if (asksOne) {
        const request = requestOf(step, (ctx.lastCall && ctx.lastCall.args) || [])
        if (request) out.request = request
        ctx.lastFault = { ...out.fault, text: faultText(first) }
      }
    } else if (asksOne) ctx.lastFault = null
    // a wrong answer that came after a failure says so, in plain words, whichever step noticed it
    if (out.fatal === 'wrong_answer' && ctx.lastFault && out.error && typeof out.error.message === 'string') {
      const { text, ...fault } = ctx.lastFault
      out.error = { ...out.error, message: `while ${text}, ${out.error.message}` }
      if (!out.fault) out.fault = fault
    }
  }

  // the last call raised a UserError and nothing has looked at it yet
  uncheckedError(ctx) {
    const last = ctx.last
    if (!last || last.ok || last.checked || last.error.kind !== 'user') return null
    return wrongAnswer({ message: `the call to ${ctx.lastCall.call} raised ${raised(last.error)} and the test did not expect it`, input: ctx.lastCall, got: { error: last.error.code } })
  }

  // turns the engine's classification of one run into a step result
  settle(out) {
    if (out.kind === 'ok') return { ok: true, value: out.value }
    const fatal = FATAL[out.kind]
    return { ok: false, fatal, error: failure(out) }
  }

  // call: a contract function as a given client; the function is found by name in the services (JUDGE.md 3.1)
  async stepCall(step, ctx) {
    const e = this.engine
    const args = resolveRefs(step.args || [], ctx.vars)
    let part = step.part
    if (!part) {
      const owners = e.world.servicesDefining(step.call)
      if (owners.length !== 1) return { ok: false, fatal: 'harness', error: { kind: 'harness', message: owners.length ? `${step.call} is defined in ${owners.length} files` : `no service defines ${step.call}` } }
      part = owners[0]
    }
    const copy = e.world.nextCopy(part)
    const failuresBefore = e.world.failureEvents.length
    const out = await e.runTop({ kind: 'call', part, copy, fn: step.call, args, top: true, sig: step.sig })
    let res = this.settle(out)
    // Why an uncaught exception may count as "an error" here: a request that hit a failing part may fail, and a server answers that with a 500. When the test says it
    // expects `{error: "$any"}` right after a call in which a part was made to fail (JUDGE.md 5.3.1), the exception is that answer, so the test can go on to check
    // the retry. It never covers a failure the test did not cause, a limit, or a test that expects anything else.
    const wanted = step.expect !== undefined ? step.expect : ctx.nextStep && ctx.nextStep.expect
    if (out.kind === 'error' && e.world.failureEvents.length > failuresBefore && wanted && wanted.error === '$any') {
      res = { ok: false, error: { kind: 'user', code: 'internal_error', message: `${out.error.type}: ${out.error.message}`, status: 500 } }
    }
    ctx.lastCall = { call: step.call, args }
    // Why kept on the context and not on the result: the result is shown to the reader, and the endpoint is only needed by the status check of the next expect
    ctx.lastHttp = step.http || null
    // Why the declared type is checked here and not in the reader's code: JUDGE.md 5.3, a contract function's return value must
    // have the problem's fields and kinds, whatever the function's own hints say; a mismatch is Wrong Answer
    if (res.ok && step.returns && this.types) {
      const bad = mismatch(res.value, step.returns, this.types)
      if (bad) res = wrongAnswer({ message: `${step.call} must return ${step.returns}: ${bad}`, input: ctx.lastCall, expected: step.returns, got: res.value })
    }
    if (res.ok && step.as) ctx.vars[step.as] = clone(res.value)
    else if (!res.ok && step.as && wanted && wanted.error === '$any' && wanted.orOk === true) ctx.vars[step.as] = NO_RESULT
    res.input = ctx.lastCall
    ctx.last = res
    return res
  }

  // expect: compares the last result with a partial match, a type word or {error: code} (JUDGE.md 5.3.1)
  async stepExpect(step, ctx) {
    const last = ctx.last
    if (!last) return { ok: false, fatal: 'harness', error: { kind: 'harness', message: 'expect has no call before it' } }
    last.checked = true
    return this.verify(resolveExpected(step.expect, ctx.vars), last, ctx)
  }

  // Shared by expect and expect_query. A UserError is compared as {error: code, message}, so `{error: "payment_failed"}` is the
  // same partial match as any other; a call that returned a value is compared as that value.
  verify(expected, last, ctx) {
    // `{ error: "$any", orOk: true }` accepts a failure of any kind and also a result: for a call a correct design may or may not fail, such as one that retries inside
    if (expected && expected.orOk === true && expected.error === '$any') {
      if (last.ok) return { ok: true, value: null }
      expected = { error: '$any' }
    }
    const got = last.ok ? last.value : { error: last.error.code, message: last.error.message }
    const wantsError = typeof expected === 'object' && expected !== null && Object.hasOwn(expected, 'error')
    // Why a failed call is never compared unless the test asked for an error: the {error, message} stand-in is a dict, so "$dict",
    // "$any", {} or a partial match would pass a call that failed, and a reader who raises on every input would get a pass
    if (!last.ok && !wantsError) {
      return wrongAnswer({ message: `${ctx.lastCall.call} raised ${raised(last.error)} instead of returning a result`, input: ctx.lastCall, expected, got })
    }
    const bad = compare(expected, got)
    if (!bad) return this.checkStatus(expected, last, ctx)
    // Why its own wording: a call that ended in a UserError was compared with a result, and "status: missing" would hide why
    const message = last.ok || wantsError ? bad.message : `${ctx.lastCall.call} raised ${raised(last.error)} instead of returning a result`
    return wrongAnswer({ message, at: bad.at, input: ctx.lastCall, expected, got })
  }

  // Why a status check after the match: a function the problem serves as an endpoint answers each expected error with the status the problem lists (the judge file's
  // `http.errors`), so a code raised as HTTPException with another status is a Wrong Answer. A UserError has no status and passes, as it always did.
  checkStatus(expected, last, ctx) {
    const http = ctx.lastHttp
    const status = !last.ok ? last.error.status : undefined
    const listed = http && status !== undefined ? (http.errors || []).find((x) => x.code === last.error.code) : null
    if (!listed || listed.status === status) return { ok: true, value: null }
    const where = `${ctx.lastCall.call} (${http.method} ${http.path})`
    return wrongAnswer({ message: `${where} must answer ${JSON.stringify(last.error.code)} with status ${listed.status}, but your code raised ${raised(last.error)}`, input: ctx.lastCall, expected: { error: last.error.code, status: listed.status }, got: { error: last.error.code, status } })
  }

  // expect_external: how many times an outside service's function was called, optionally with matching arguments (null = any)
  async stepExpectExternal(step, ctx) {
    const [name, fn] = String(step.expect_external).split('.')
    const mock = this.engine.world.externals.get(name)
    if (!mock) return { ok: false, fatal: 'harness', error: { kind: 'harness', message: `no external called ${name}` } }
    const times = step.times ?? 1
    const args = step.with === undefined ? undefined : resolveRefs(step.with, ctx.vars)
    const count = mock.countCalls(fn, args)
    if (count === times) return { ok: true, value: null }
    return wrongAnswer({ message: `${name}.${fn} was called ${count} time${count === 1 ? '' : 's'}, expected ${times}`, input: ctx.lastCall, expected: { external: `${name}.${fn}`, times, ...(args && { with: args }) }, got: { times: count } })
  }

  // expect_query: calls a contract read function and compares in one step, for checks like "the history shows every status in order"
  async stepExpectQuery(step, ctx) {
    const out = await this.stepCall({ call: step.expect_query, args: step.args, sig: step.sig, returns: step.returns, http: step.http, expect: step.expect }, ctx)
    if (!out.ok && out.fatal) return out
    ctx.last.checked = true
    return this.verify(resolveExpected(step.expect, ctx.vars), ctx.last, ctx)
  }

  // deliver: handles waiting messages until none are left, at most 1,000 (JUDGE.md 5.3.1)
  async stepDeliver() {
    const e = this.engine
    const w = e.world
    let delivered = 0
    const userErrors = []
    while (w.pending.length) {
      if (delivered >= C.MAX_DELIVERIES) return { ok: false, fatal: 'runtime_error', error: { kind: 'exception', type: 'DeliverLimit', message: `deliver stopped after ${C.MAX_DELIVERIES} messages; a handler may be publishing without end`, traceback: [] } }
      const m = w.pending.shift()
      delivered += 1
      const consumers = w.consumersOf(m.topic)
      const topic = w.topics.get(m.topic)
      // a queue gives each message to one consumer; pubsub and streams give it to every consumer (JUDGE.md 3.3)
      let targets = consumers
      if (topic.mode === 'queue' && consumers.length) {
        targets = [consumers[topic.nextConsumer % consumers.length]]
        topic.nextConsumer += 1
      }
      // a topic that was told to deliver twice (at-least-once, JUDGE.md 5.3 "fault")
      const dup = w.duplicate.get(m.topic) || 0
      if (dup > 0) w.duplicate.set(m.topic, dup - 1)
      for (const t of targets) {
        for (let time = 0; time < (dup > 0 ? 2 : 1); time++) {
          const out = await e.runTop({ kind: 'handler', part: t.service, copy: w.nextCopy(t.service), fn: t.fn, args: [clone(m.msg)] })
          // a UserError from a handler is recorded and the rest of the messages are still delivered
          if (out.kind === 'user_error') userErrors.push(userErrorNote(out, { topic: m.topic, part: t.service, fn: t.fn }))
          else if (out.kind !== 'ok') return this.settle(out)
        }
      }
    }
    return { ok: true, value: userErrors.length ? { delivered, userErrors } : { delivered } }
  }

  // advance: moves the virtual clock; schedules that fall inside the step fire, in time order, with the clock at their time
  async stepAdvance(step, ctx) {
    const e = this.engine
    const w = e.world
    const target = w.clock.now() + parseDuration(step.advance)
    let fires = 0
    let capped = false
    const userErrors = []
    for (;;) {
      let due = null
      for (const s of w.schedules) if (s.next <= target && (!due || s.next < due.next)) due = s
      if (!due) break
      if (fires >= C.MAX_SCHEDULE_FIRES) {
        // Why a cap and not an error: a 1-second schedule advanced by a year is the test's doing, not the reader's, so
        // it must not be a Runtime Error; firing stops, every schedule jumps past the target, and a harness note says so
        for (const s of w.schedules) if (s.next <= target) s.next += (Math.floor((target - s.next) / s.every) + 1) * s.every
        capped = true
        ctx.result.notes = ctx.result.notes || []
        ctx.result.notes.push({ kind: 'schedule_cap', message: `advance stopped after ${C.MAX_SCHEDULE_FIRES} schedule runs; the schedules were moved past the end of the step` })
        break
      }
      fires += 1
      w.clock.t = due.next
      due.next += due.every
      const out = await e.runTop({ kind: 'schedule', part: due.service, copy: w.nextCopy(due.service), fn: due.fn, args: [] })
      // a UserError from a schedule is recorded; the other schedules still fire and the clock still reaches the target
      if (out.kind === 'user_error') userErrors.push(userErrorNote(out, { schedule: due.part, part: due.service, fn: due.fn, at: due.next - due.every }))
      else if (out.kind !== 'ok') return this.settle(out)
    }
    w.clock.t = target
    const value = { fires }
    if (capped) value.capped = true
    if (userErrors.length) value.userErrors = userErrors
    return { ok: true, value }
  }

  // fault: restart_services, flush_caches, duplicate_delivery, external (scripted behaviour), or { fail, with, calls }
  async stepFault(step) {
    const e = this.engine
    const w = e.world
    // Why an object: the other faults are one word, but this one needs to say which part, how it fails and how many calls
    if (step.fault !== null && typeof step.fault === 'object') {
      const f = step.fault
      const how = f.with
      const calls = f.calls === undefined ? 1 : f.calls
      if (typeof f.fail !== 'string' || (how !== 'error' && how !== 'timeout') || !Number.isInteger(calls) || calls < 1) {
        return { ok: false, fatal: 'harness', error: { kind: 'harness', message: `a fail fault needs { fail: a part, with: "error" or "timeout", calls: a whole number from 1 }, not ${JSON.stringify(f)}` } }
      }
      const problem = w.failNext({ part: f.fail, with: how, calls })
      return problem ? { ok: false, fatal: 'harness', error: { kind: 'harness', message: problem } } : { ok: true, value: null }
    }
    switch (step.fault) {
      case 'restart_services': {
        const out = await e.restartServices()
        return out.kind === 'ok' ? { ok: true, value: null } : this.settle(out)
      }
      case 'flush_caches':
        w.flushCaches()
        return { ok: true, value: null }
      case 'duplicate_delivery':
        w.duplicate.set(step.topic, step.count ?? Infinity)
        return { ok: true, value: null }
      case 'external': {
        const mock = w.externals.get(step.name)
        if (!mock) return { ok: false, fatal: 'harness', error: { kind: 'harness', message: `no external called ${step.name}` } }
        mock.script(step.fn, step.behaviour, step.times ?? 1)
        return { ok: true, value: null }
      }
      default:
        return { ok: false, fatal: 'harness', error: { kind: 'harness', message: `unknown fault ${JSON.stringify(step.fault)}` } }
    }
  }
}

module.exports = { ScenarioRunner }
