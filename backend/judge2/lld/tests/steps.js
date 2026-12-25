// One test row as the runner uses it, and how its responses are judged (23-LLD-JUDGE-PLAN.md section 9, "A test run":
// steps 2, 5, 6 and 7). The three test kinds share all of this; each kind only adds its own rules (tests/kinds/).
//
// A row (tests.visible.yaml, tests.hidden.yaml, or a generated L-G01/L-G02 row) is turned ONCE, when the problem loads,
// into: plain steps for the Python executor (katta/testrun.py), the captures each step takes, and the expectations.
// Why once: a problem's rows are judged for every design and every Run; parsing "POST /links" or "1d" per run repeats
// work, and a mistake in a row must surface at load (CI), not in a reader's result.
const { findEndpoint } = require('../load/problemFiles')
const { durationMs } = require('../load/duration')
const { VAR_RE, resolve, sameValue, canonical } = require('../checks/values')
const { normalCheck } = require('../checks')
const { eventOf } = require('../checks/matches_model')

// "1d" -> 86400000. Why strict: the schema already allows only these forms; anything else is a bug in a generated row.
function advanceMs(text) {
  const ms = durationMs(text)
  if (ms === null) throw new Error(`advance ${JSON.stringify(text)} is not a whole number and a unit (ms, s, m, h, d)`)
  return ms
}

// Every "$name" in an expected body, with its path, in document order. Why paths: the executor takes a captured
// value from that place in the response (katta/testrun.py _take).
function varPaths(value, at = [], out = []) {
  if (typeof value === 'string') {
    const m = VAR_RE.exec(value)
    if (m) out.push({ name: m[1], path: at })
  } else if (Array.isArray(value)) value.forEach((v, i) => varPaths(v, [...at, i], out))
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) varPaths(v, [...at, k], out)
  return out
}

// One `send` of a row -> { type: 'send', method, path, body, query, expect, expectAny, captures, endpoint }.
// `bound` is the set of captures defined so far; a "$name" in an `expect` body not yet bound is captured by this step.
// Why no captures inside at_once or expect_any: which outcome happened is not known in advance, so a value captured by
// only one of them would be undefined in the others (the loader refuses it, load/problemFiles.js).
function sendStep(raw, endpoints, bound, mayCapture) {
  const space = raw.send.indexOf(' ')
  const method = raw.send.slice(0, space)
  const path = raw.send.slice(space + 1)
  const ep = findEndpoint(endpoints, method, path)
  const captures = []
  if (mayCapture && raw.expect) {
    for (const v of varPaths(raw.expect.body)) {
      if (!bound.has(v.name)) { bound.add(v.name); captures.push(v) }
    }
  }
  return {
    type: 'send',
    method,
    path,
    ...(raw.body !== undefined ? { body: raw.body } : {}),
    ...(raw.query !== undefined ? { query: raw.query } : {}),
    expect: raw.expect || null,
    expectAny: raw.expect_any || null,
    captures,
    endpoint: ep ? `${ep.method} ${ep.path}` : null,
  }
}

// Why these words: what a user's app or phone does (faults/client.js KIND)
const CLIENT_STEPS = Object.keys(require('../faults/client').KIND)

// Why `messages` apart from the arguments: it is what the judge expects, never what the part is told
function clientStep(name, { messages, ...args }) {
  return { type: 'client', do: name, args, ...(messages && { messages }) }
}

// A row -> the runner's test. `meta` = { visibility, layer, generic, endpoints (load/problemFiles.js readEndpoints
// form), case }. Why the row's own fields are kept apart from the derived ones: a hidden test's result may show only
// its title (21 section 7.4), and the result builder reads exactly the fields it may show.
function normalizeRow(row, meta) {
  const bound = new Set()
  const steps = row.steps.map((s) => {
    if (s.send) return sendStep(s, meta.endpoints, bound, true)
    if (s.advance) return { type: 'advance', ms: advanceMs(s.advance) }
    if (s.stand_in) return { type: 'fault', fault: 'stand_in', params: s.stand_in }
    const client = CLIENT_STEPS.find((name) => s[name])
    if (client) return clientStep(client, s[client])
    return { type: 'at_once', sends: s.at_once.map((x) => sendStep(x, meta.endpoints, bound, false)) }
  })
  const atOnceIndex = steps.findIndex((s) => s.type === 'at_once')
  const sends = steps.flatMap((s) => (s.type === 'send' ? [s] : s.type === 'at_once' ? s.sends : []))
  const lastSend = steps.map((s) => s.type).lastIndexOf('send')
  return {
    id: row.id,
    title: row.title,
    why: row.why,
    kind: row.kind,
    catches: row.catches || [],
    visibility: meta.visibility,
    layer: meta.layer,
    generic: meta.generic || null,
    // Why `case`: L-G01 and L-G02 are one generic id with one row per endpoint example or listed error
    case: meta.case || null,
    // Why `source`: an L-G02 request made from a visible test's set-up says so, so its failure can be traced back
    source: meta.source || null,
    // Why kept: no generic test is made from the test of the description's examples (runner/suite.js)
    fromDescription: row.from_description === true,
    // Why `stage` on the row: the verdict of a failure depends on the stage the test belongs to (21 section 7.1)
    stage: meta.stage,
    steps,
    atOnceIndex: atOnceIndex === -1 ? null : atOnceIndex,
    lastSendIndex: lastSend === -1 ? null : lastSend,
    check: normalCheck(row.check),
    // Why per test: the result's per-endpoint status counts each endpoint a test sends to (23 section 3, LldResult)
    endpoints: meta.endpointsUnderTest || [...new Set(sends.map((s) => s.endpoint).filter(Boolean))],
    python: pythonSteps(steps),
  }
}

// The executor's steps (katta/testrun.py). Why only what it needs: it runs, it never judges.
function pythonSteps(steps) {
  const send = (s) => ({ method: s.method, path: s.path, ...(s.body !== undefined ? { body: s.body } : {}), ...(s.query !== undefined ? { query: s.query } : {}) })
  return steps.map((s) => {
    if (s.type === 'advance') return { advance_ms: s.ms }
    // Why still a name here: which parts a fault hits depends on the design, known only when the test runs
    if (s.type === 'fault') return { fault: s.fault, ...(s.params ? { params: s.params } : {}) }
    // Why `keep`: the judge reads the part's answer (whether it connected, what arrived)
    if (s.type === 'client') return { fault: 'client', params: { do: s.do, args: s.args }, keep: true }
    if (s.type === 'at_once') return { at_once: s.sends.map((x) => ({ send: send(x) })) }
    return { send: send(s), captures: s.captures, ...(s.skipUnbound ? { skip_unbound: true } : {}) }
  })
}

// ---- judging -------------------------------------------------------------------------------------------------------

// A trace's response as checks and expectations read it. Why `error`: a reader exception or a limit is what turns a
// failure into Runtime Error or Time/Memory Limit Exceeded (verdict/verdict.js).
function responseOf(trace) {
  if (!trace) return null
  const r = trace.response || {}
  return { status: r.status_code ?? null, body: r.body, error: trace.error || null }
}

// Where `actual` differs from `expected`, or null. 21 section 3.2: extra fields pass, a missing or different one
// fails. A "$name" already captured must equal its value; one this very step captures must only be present.
function bodyProblem(expected, actual, bindings, capturedHere, at) {
  if (typeof expected === 'string') {
    if (expected.startsWith('$$')) expected = expected.slice(1)
    else {
      const m = VAR_RE.exec(expected)
      if (m) {
        if (actual === undefined) return `${at} is missing`
        if (capturedHere.has(m[1])) return null
        return sameValue(actual, bindings[m[1]]) ? null : `${at} is ${JSON.stringify(actual)}, expected $${m[1]} = ${JSON.stringify(bindings[m[1]])}`
      }
    }
  }
  if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
    if (!actual || typeof actual !== 'object' || Array.isArray(actual)) return `${at} is ${JSON.stringify(actual)}, expected an object`
    for (const [k, v] of Object.entries(expected)) {
      if (actual[k] === undefined) return `${at}.${k} is missing`
      const p = bodyProblem(v, actual[k], bindings, capturedHere, `${at}.${k}`)
      if (p) return p
    }
    return null
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return `${at} is ${JSON.stringify(actual)}, expected ${expected.length} items`
    for (let i = 0; i < expected.length; i++) {
      const p = bodyProblem(expected[i], actual[i], bindings, capturedHere, `${at}[${i}]`)
      if (p) return p
    }
    return null
  }
  return sameValue(expected, actual) ? null : `${at} is ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`
}

// Why the status first: a wrong status explains every later field difference (an error body has no url).
function expectProblem(expect, response, bindings, capturedHere = new Set()) {
  if (!response) return 'was not run'
  if (response.status !== expect.status) return `status ${response.status}, expected ${expect.status}`
  return expect.body === undefined ? null : bodyProblem(expect.body, response.body, bindings, capturedHere, 'body')
}

// A send's expectation in a form safe to show: the captures filled in, so the reader sees the value they generated.
const shownExpect = (expect, bindings) => (expect ? { status: expect.status, ...(expect.body !== undefined ? { body: resolve(expect.body, bindings) } : {}) } : null)

// Where the response of a retried request differs from the first one, in status or in `fields`, or null (L-G06).
function sameProblem(first, again, fields) {
  if (!first || !again) return 'was not run'
  const pickOf = (r) => canonical([r.status, ...fields.map((f) => (r.body && typeof r.body === 'object' ? r.body[f] : undefined))])
  return pickOf(first) === pickOf(again) ? null : `sent again, it answered ${again.status} ${JSON.stringify(again.body)} after ${first.status} ${JSON.stringify(first.body)}; a retry must give the same answer`
}

// A step answered with a status after which the run cannot be judged (L-G08, L-G12; transformers/common.js tolerate)
const endsAt = (step, result) => !!(step.endsRunOn && result && result.trace && step.endsRunOn.includes(responseOf(result.trace).status))
// Was any step answered with a fault status it tolerates? Why exported: the test's check is not run then (tests/run.js)
const toleratedAnswer = (test, results) => test.steps.some((s, i) => !!(s.tolerated && results[i] && results[i].trace && s.tolerated.includes(responseOf(results[i].trace).status)))

// The first failing step of one run (a test's whole run, or one schedule of a race), or null.
// Why only the first: later steps usually fail because of it (a create that failed leaves nothing to open), and the
// reader fixes the first one first.
// `results[i]` is what the executor returned for step i ({ request, trace } | { advance_ms } | { at_once: schedule }).
// Why `at`: a transformed test reports the step of the visible test it was made from, not its own longer numbering.
function firstFailure(test, results, bindings, stopped, schedule) {
  for (let i = 0; i < test.steps.length; i++) {
    const step = test.steps[i]
    const result = results[i]
    const at = step.at ?? step.origin ?? i
    if (step.type === 'advance' || step.type === 'fault') continue
    if (step.type === 'client') {
      const reason = results[i] ? clientProblem(step, results[i].results || [], bindings) : 'was not run'
      if (reason) return { step: at, reason }
      continue
    }
    if (step.type === 'send') {
      // Why passed over: a generated request whose value was never made is not sent (testrun.py, skip_unbound)
      if (result && result.skipped) continue
      if (!result) return { step: at, reason: stopped && stopped.step === i ? stopped.message : 'was not run' }
      const response = responseOf(result.trace)
      const here = new Set(step.captures.map((c) => c.name))
      const failing = (step.expect ? expectProblem(step.expect, response, bindings, here) : anyProblem(step.expectAny, response, bindings, here))
        || (step.sameAs === undefined ? null : sameProblem(responseOf(results[step.sameAs] && results[step.sameAs].trace), response, step.fields))
      if (failing) return { step: at, reason: failing, request: result.request, expected: step.expect ? shownExpect(step.expect, bindings) : (step.expectAny || []).map((e) => shownExpect(e, bindings)), actual: response, trace: result.trace }
      if (endsAt(step, result)) return null
      continue
    }
    // at_once: each racing send against its own expectation, in this schedule
    for (let k = 0; k < step.sends.length; k++) {
      const send = step.sends[k]
      const trace = schedule.traces[k]
      const response = responseOf(trace)
      if (!send.expect && !send.expectAny) continue
      const failing = send.expect ? expectProblem(send.expect, response, bindings) : anyProblem(send.expectAny, response, bindings)
      if (failing) return { step: at, send: k, reason: failing, request: schedule.requests[k], expected: send.expect ? shownExpect(send.expect, bindings) : send.expectAny.map((e) => shownExpect(e, bindings)), actual: response, trace }
    }
  }
  return null
}

// Why a count and not only the listed ones: "one message each" and "nothing after leaving" are the promises tested
function clientProblem(step, answers, bindings) {
  const kind = require('../faults/client').KIND[step.do]
  if (!answers.length) return `your design has no ${kind.replace('-', ' ')} to ${step.do}`
  if (step.do === 'connect' && !answers.every((a) => a.connected)) return `the gateway refused the connection ${step.args.id}: it is down or full`
  if (!step.messages) return null
  const got = answers.flat()
  const who = step.args.id ?? step.args.to
  if (got.length !== step.messages.length) return `${who} got ${got.length} messages ${JSON.stringify(got).slice(0, 300)}, expected ${step.messages.length}`
  return bodyProblem(step.messages, got, bindings, new Set(), 'messages')
}

// Why "none matched" lists the closest reasons: the reader needs to know what each allowed answer wanted.
function anyProblem(list, response, bindings, capturedHere) {
  if (!list) return null
  const reasons = []
  for (const e of list) {
    const p = expectProblem(e, response, bindings, capturedHere)
    if (!p) return null
    reasons.push(p)
  }
  return `matched none of the ${list.length} allowed responses (${reasons.join('; ')})`
}

// What a check sees (checks/index.js): one response per step, the at_once responses of this run, the captures, and
// the requests in order with their answers (`events`, for matches_model).
// Why per run: in a race each schedule is its own run, and the rule must hold in every one of them.
// Why by `origin`: a check's step numbers are those of the test it was written for, also after a transformer
// Why `outside`: the calls each outside service logged, for a check that asked for them (checks/outside_calls.js)
function checkInput(test, results, bindings, schedule, outside = []) {
  const steps = []
  test.steps.forEach((s, i) => {
    const at = s.origin === undefined ? i : s.origin
    if (at !== null) steps[at] = s.type === 'send' && results[i] && results[i].trace ? responseOf(results[i].trace) : null
  })
  return {
    steps,
    atOnce: schedule ? schedule.traces.map(responseOf) : [],
    bindings,
    outside,
    lastSendIndex: test.lastSendIndex,
    events: results.filter((r) => r && r.trace).map((r) => eventOf(r.request, r.trace)),
  }
}

module.exports = { normalizeRow, advanceMs, expectProblem, firstFailure, toleratedAnswer, checkInput, eventOf, pythonSteps, responseOf, varPaths }
