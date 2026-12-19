'use strict'
// Why this file exists: the page's "Try an endpoint" panel (JUDGE.md 5.9) lets a reader send a request to the endpoints they have written, advance the clock,
// empty the caches and restart the services, and see what each request did and which parts it went through. It is not a test and never a verdict, so it
// is not judge.js: it compiles and checks the files the same way (partial.js, so endpoints not written do not block the ones that are), then replays the
// whole list of steps in a fresh world, with the scenario runner's own clock, fault and call code. Stateless on purpose: the page sends every step of the
// session each time, so the same steps always give the same answers. The browser runs this; the server never does.
const { Engine } = require('./engine')
const { ScenarioRunner } = require('./scenario')
const { buildLayout, makeAllow, engineParts, pathTo, firstOf, fileOf } = require('./parts')
const { classifyParts } = require('./compile')
const { checkCompiled } = require('./partial')
const { mismatch } = require('./types')
const { parseDuration } = require('./clock')

// the most steps one session may have; the page sends all of them every time
const MAX_STEPS = 50
const KINDS = ['request', 'advance', 'fault', 'restart']
const FAULTS = ['flush_caches']

// "name: type" -> "type" and "name" (JUDGE.md 8.1)
const typeOfParam = (p) => p.slice(p.indexOf(':') + 1).trim()
const nameOfParam = (p) => p.split(':')[0].trim()

// Why a throw: a list of steps that is not one is a bug in the page, not something the reader typed (as judgeDesign does for a wrong `mode`)
const checkSteps = (steps) => {
  if (!Array.isArray(steps) || steps.length > MAX_STEPS) throw new Error(`steps must be a list of at most ${MAX_STEPS} steps`)
  steps.forEach((s, i) => {
    const kinds = s && typeof s === 'object' ? KINDS.filter((k) => Object.hasOwn(s, k)) : []
    if (kinds.length !== 1) throw new Error(`step ${i + 1} must be exactly one of request, advance, fault or restart`)
    const v = s[kinds[0]]
    const ok =
      kinds[0] === 'request'
        ? v && typeof v === 'object' && typeof v.endpoint === 'string' && (v.args === undefined || (v.args && typeof v.args === 'object' && !Array.isArray(v.args)))
        : kinds[0] === 'fault'
          ? FAULTS.includes(v)
          : kinds[0] === 'restart'
            ? v === true
            : typeof v === 'string' || typeof v === 'number'
    if (!ok) throw new Error(`step ${i + 1}: a bad ${kinds[0]}`)
  })
}

// the reader's own last frame of a traceback ({ file, line }), which is where the code stopped
const frameOf = (traceback) => (traceback && traceback.length ? traceback[traceback.length - 1] : null)

// How a run that did not end well is told to the reader: { type, message, file?, line? } and, for a limit, which one. `stop` says no step after it can run (a limit
// or a broken worker: the whole session shares them); a crash or an error of one step is not a stop.
const failureOf = (out, options) => {
  const e = out.error || {}
  if (out.fatal === 'tle') {
    const text = e.limit === 'sdk_calls' ? `made more than ${options.maxSdkCalls} SDK calls in this session` : `ran more than ${options.linesPerScenario} lines of your code in this session`
    return { stop: true, error: { type: 'TimeLimitExceeded', message: text, limit: e.limit } }
  }
  if (out.fatal === 'mle') return { stop: true, error: { type: 'MemoryLimitExceeded', message: 'used more memory than the judge allows' } }
  if (out.fatal === 'protocol') return { stop: true, error: { type: 'JudgeError', message: 'the harness protocol was broken' } }
  if (e.kind === 'user') return { stop: false, error: { type: e.status === undefined ? 'UserError' : 'HTTPException', code: e.code, message: e.message } }
  const f = frameOf(e.traceback)
  return { stop: false, error: { type: e.type || 'Error', message: e.message, ...(f && { file: f.file, line: f.line }) } }
}

// the problem's endpoint a crash of the judge's own worker belongs to: the session cannot go on
const goneError = (e) => ({ type: e.reason === 'timeout' ? 'JudgeTimeout' : 'JudgeError', message: e.reason === 'timeout' ? 'cut off by the time limit; long built-in work on big data is the usual cause' : 'the judge worker ended while running your code' })

// what a request touched, from the trace of its run: the counts, and the parts in the order they were first used (as canvas part ids)
const touched = (layout, events) => {
  const ids = []
  let reads = 0
  let writes = 0
  let cacheHits = 0
  let cacheMisses = 0
  for (const ev of events) {
    if (ev.op === 'db_read') reads += 1
    if (ev.op === 'db_write') writes += 1
    if (ev.op === 'cache_get') ev.hit ? (cacheHits += 1) : (cacheMisses += 1)
    // a target is "store.table", "service.function", a cache's or a topic's name; an outside service has no part of its own on the canvas
    const stem = ev.target && ['call', 'db_open', 'db_read', 'db_write', 'tx', 'cache_get', 'cache_set', 'cache_delete', 'publish'].includes(ev.op) ? String(ev.target).split('.')[0] : null
    const node = stem ? firstOf(layout.byStem.get(stem)) : null
    if (node) ids.push(node.id)
  }
  return { ids, reads, writes, cacheHits, cacheMisses }
}

// Replays a session of steps in a fresh world.
//   host, judge, canvas, files, lookup, options: as judgeDesign has them (the judge may be the public one: no hidden test is needed)
//   steps: [{ request: { endpoint, args } } | { advance: "2h" } | { fault: "flush_caches" } | { restart: true }], at most 50
// Returns { ok: true, steps: [result per step] } or { ok: false, stage: 'compile' | 'wiring', errors } (the shapes of judgeDesign's errors).
const tryEndpoints = async (host, { judge, canvas, files, lookup, steps, options = {} }) => {
  checkSteps(steps)
  const doc = files || {}
  const sources = doc.files || {}
  const externals = new Set((judge.externals || []).map((e) => e.name))
  const layout = buildLayout(canvas, lookup)
  const cls = classifyParts(layout, doc, judge, externals)
  const extra = doc.language !== 'python' ? [{ code: 'language', message: 'the files must be Python (language "python")' }] : []
  const allow = makeAllow(layout, externals)
  const routes = new Map()
  const skip = new Set()
  const engine = new Engine({ host, parts: engineParts(layout, sources, judge), options: { ...options, allow, routes, skip } })
  let compile
  try {
    compile = await engine.begin(sources, { types: judge.types || {} })
  } catch (e) {
    if (!e.hostGone) throw e
    return { ok: false, stage: 'compile', errors: [{ code: 'cut_off', message: goneError(e).message }] }
  }
  // Why every endpoint rule is the partial one: an endpoint not written, and a part nothing written uses, must not stop the reader from trying the rest
  const check = checkCompiled({ compile, layout, cls, extra, judge, sources, allow, externals, endpoints: true, partial: true, always: true })
  if (check.stop) return { ok: false, stage: check.stop.verdict === 'Compile Error' ? 'compile' : 'wiring', errors: check.stop.errors }
  for (const [part, fns] of check.routes) routes.set(part, fns)
  for (const s of check.skip) skip.add(s)

  const types = judge.types || {}
  const functions = new Map((judge.functions || []).map((f) => [f.name, f]))
  const unwritten = check.unwritten || new Set()
  const runner = new ScenarioRunner(engine, { types })
  const ctx = { vars: {}, last: null, result: {} }
  const limits = { linesPerScenario: engine.options.linesPerScenario, maxSdkCalls: engine.options.maxSdkCalls }
  const out = []
  let stopped = null

  // one request: the arguments are checked first, then the function runs in the world the earlier steps left
  const request = async ({ endpoint, args = {} }) => {
    const fn = functions.get(endpoint)
    const base = { type: 'request', endpoint, method: fn && fn.http ? fn.http.method : null, path: fn && fn.http ? fn.http.path : null }
    const answer = (status, extra = {}) => ({ ...base, status, body: null, error: null, problems: [], route: [], reads: 0, writes: 0, cacheHits: 0, cacheMisses: 0, log: '', ...extra })
    // the path with the {names} filled in, so the page shows the request as it would be sent
    const path = fn && fn.http ? fn.http.path.replace(/\{([^}]*)\}/g, (all, n) => (Object.hasOwn(args, n) ? encodeURIComponent(String(args[n])) : all)) : null
    if (!fn) return answer(404, { error: { type: 'NotFound', message: `this problem has no endpoint called ${endpoint}` }, problems: [`this problem has no endpoint called ${endpoint}`] })
    if (unwritten.has(endpoint) || !check.ep.served.has(endpoint)) return answer(501, { path, error: { type: 'NotImplemented', message: 'not written yet' }, problems: ['not written yet'] })
    // JUDGE.md 5.9: what FastAPI does, a wrong or missing field is a 422 that names it, and the code does not run
    const bad = fn.params.flatMap((p) => {
      const name = nameOfParam(p)
      if (!Object.hasOwn(args, name)) return [`${name}: field required`]
      const why = mismatch(args[name], typeOfParam(p), types, name)
      return why ? [why] : []
    })
    if (bad.length) return answer(422, { path, error: { type: 'RequestValidationError', message: bad.join('; ') }, problems: bad })

    const served = check.ep.served.get(endpoint)
    const copy = engine.world.peekCopy(served.stem)
    const logFrom = engine.log.length
    const violations = engine.violations.length
    // Why no `returns` in the step: the answer is checked below, so a wrong one is shown beside its problem and not turned into a failure
    const res = await runner.stepCall({ call: endpoint, part: served.stem, args: fn.params.map((p) => args[nameOfParam(p)]), http: fn.http }, ctx)
    const events = engine.world.trace.filter((ev) => ev.root === engine.rootId)
    const t = touched(layout, events)
    const client = layout.clients.find((c) => c.app === fn.client)
    const servers = layout.byStem.get(served.stem)
    const front = client ? servers.filter((n) => pathTo(layout, client.id, n.id)) : []
    const server = (front.length ? front : servers)[copy % (front.length || servers.length)]
    const way = client && front.length ? pathTo(layout, client.id, server.id) : [server.id]
    const route = [...new Set([...way, ...t.ids])]
    const problems = []
    // a wiring rule broken by this request, even when the code caught the error and went on (JUDGE.md 5.2)
    for (const v of engine.violations.slice(violations)) problems.push(`${v.op}("${v.to}"): ${v.reason === 'no arrow' ? `there is no arrow from the part running ${fileOf(layout, v.from)} to the part running ${fileOf(layout, v.to)}` : v.reason}`)
    const result = { path, route, reads: t.reads, writes: t.writes, cacheHits: t.cacheHits, cacheMisses: t.cacheMisses, log: engine.log.slice(logFrom).join('') }
    if (res.ok) {
      // the payload check of JUDGE.md 5.3, reused: the answer is still shown, with the problem beside it
      const why = fn.returns ? mismatch(res.value, fn.returns, types) : null
      if (why) problems.push(`${endpoint} must return ${fn.returns}: ${why}`)
      return answer(fn.http ? fn.http.status : 200, { ...result, body: res.value, problems })
    }
    const f = failureOf(res, limits)
    if (f.stop) stopped = f.error
    if (res.error.kind === 'user') {
      const listed = fn.http ? (fn.http.errors || []).find((x) => x.code === res.error.code) : null
      // a UserError has no status of its own: the problem's, else 400; an HTTPException keeps its own, and a different one from the problem's is a problem
      const status = res.error.status !== undefined ? res.error.status : listed ? listed.status : 400
      if (res.error.status !== undefined && listed && listed.status !== status) problems.push(`answered ${JSON.stringify(res.error.code)} with status ${status}, but the problem lists ${listed.status} for it`)
      return answer(status, { ...result, body: { error: res.error.code, message: res.error.message }, error: f.error, problems })
    }
    return answer(500, { ...result, error: f.error, problems: [...problems, `${f.error.type}: ${f.error.message}`] })
  }

  // advance, a fault or a restart: the scenario runner's own code, and an error in one is told and does not end the session
  const other = async (step) => {
    const kind = KINDS.find((k) => Object.hasOwn(step, k))
    const base = { type: kind, ...(kind === 'advance' && { advance: step.advance }), ...(kind === 'fault' && { fault: step.fault }) }
    let res
    if (kind === 'advance') {
      try {
        parseDuration(step.advance)
      } catch (e) {
        return { ...base, ok: false, error: { type: 'ValueError', message: `${JSON.stringify(step.advance)} is not a time: write it like 30s, 10m, 2h or 1d` } }
      }
      res = await runner.stepAdvance(step, ctx)
    } else {
      res = await runner.stepFault({ fault: kind === 'restart' ? 'restart_services' : step.fault })
    }
    if (res.ok) return { ...base, ok: true, ...(res.value || {}) }
    const f = failureOf(res, limits)
    if (f.stop) stopped = f.error
    return { ...base, ok: false, error: f.error }
  }

  let loaded
  try {
    await engine.freshWorld(true)
    loaded = await engine.loadAll()
  } catch (e) {
    if (!e.hostGone) throw e
    stopped = goneError(e)
  }
  // a file that fails while it loads fails every request the same way; there is no world to advance or empty
  const LOAD_LIMITS = { tle: 'tle', mle: 'mle', protocol: 'protocol' }
  const loadError = loaded ? failureOf({ error: loaded.out.error || { limit: loaded.out.limit }, fatal: LOAD_LIMITS[loaded.out.kind] }, limits).error : null
  for (const step of steps) {
    const kind = KINDS.find((k) => Object.hasOwn(step, k))
    if (stopped || (loadError && kind !== 'request')) {
      out.push({ type: kind, skipped: true, message: stopped ? `skipped: ${stopped.message}` : `skipped: ${fileOf(layout, loaded.part)} failed while loading` })
      continue
    }
    if (loadError) {
      const fn = functions.get(step.request.endpoint)
      const text = `${fileOf(layout, loaded.part)} failed while loading: ${loadError.type}: ${loadError.message}`
      out.push({ type: 'request', endpoint: step.request.endpoint, method: fn && fn.http ? fn.http.method : null, path: fn && fn.http ? fn.http.path : null, status: 500, body: null, error: loadError, problems: [text], route: [], reads: 0, writes: 0, cacheHits: 0, cacheMisses: 0, log: '' })
      continue
    }
    try {
      out.push(kind === 'request' ? await request(step.request) : await other(step))
    } catch (e) {
      if (!e.hostGone) throw e
      // the worker ended in the middle of this step: it is the step that was running, and nothing after it can run
      stopped = goneError(e)
      out.push(kind === 'request' ? { type: 'request', endpoint: step.request.endpoint, status: 500, body: null, error: stopped, problems: [stopped.message], route: [], reads: 0, writes: 0, cacheHits: 0, cacheMisses: 0, log: '' } : { type: kind, ok: false, error: stopped })
    }
  }
  return { ok: true, steps: out }
}

module.exports = { tryEndpoints, MAX_STEPS }
