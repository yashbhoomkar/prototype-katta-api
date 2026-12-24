// Stage 3, response shapes (21-JUDGE-REWRITE.md section 7.1; 23-LLD-JUDGE-PLAN.md section 7.1): the rows of L-G01
// ("each endpoint's example request; status, fields and types match the description") and L-G02 ("each error case in
// the description gives its status and error code"), made from problem.yaml when the problem loads. Never hand-written
// (23 section 7.1: "No generic test is written by hand"), and no problem's names appear here: everything is read from
// the endpoints of the description.
//
// The rows use the tests' own step language (tests.schema.json), so they run through the same kinds, executor and
// checks as the problem's tests; only `stage: 'response'` makes their failures Wrong Response (verdict/verdict.js).
//
// Two things a description alone does not give, and how each is filled in (Decided by Claude, owner to confirm):
//  * State. An example that opens a resource ("GET /links/abc123 gives 200") needs that resource in a fresh world.
//    A path parameter whose name is a field of another endpoint's success response ("code" of the create) is taken
//    from that endpoint's first success example, run first, its value captured; the example's own value is only an
//    illustration. Without such an endpoint the example's value is sent as it is.
//  * The request behind a listed error. In order: (1) a 400 whose `when` names a request field with a limit (length,
//    pattern, range, enum) is caused by breaking that limit in the endpoint's first example, so it needs nothing
//    stored; (2) otherwise the first step of a VISIBLE problem test that expects exactly that status and code, with the
//    steps before it as its set-up (an expired link needs a create and a clock move, which the description cannot say);
//    (3) otherwise the case is skipped and says so. Visible only, because L-G02 is shown and must not reveal a hidden
//    test's inputs (21 section 7.4).
const { findEndpoint } = require('../load/problemFiles')

// Why a map or {}: problem.yaml is schema-checked by check-problem.js, not here, so a missing part must not crash the load
const mapOf = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {})
// Why from the path template: its {name} placeholders are exactly the parameters main.py reads (check-problem.js)
const PARAM_RE = /\{([^}]+)\}/g
// Why in path order: the producer steps then come in the order the reader reads the path
const pathParams = (ep) => [...ep.path.matchAll(PARAM_RE)].map((m) => m[1])
// Why "METHOD path": the endpoint's identity in problem.yaml, the tests and the result's per-endpoint status
const key = (ep) => `${ep.method} ${ep.path}`
// Why a safe capture name: a capture is [a-z_][a-z0-9_]* (tests.schema.json), and a path parameter may be "orderId"
const captureName = (param) => `p_${param.toLowerCase().replace(/[^a-z0-9_]/g, '_')}`
// Why "$$" for a literal "$": the step language reads "$x" as a capture (tests.schema.json)
const literal = (v) => { const s = encodeURIComponent(String(v)); return s.startsWith('$') ? `$${s}` : s }
// Why by the success status: an example with an error response is an error case (L-G02), not the shape of success
const successExamples = (ep) => (ep.examples || []).filter((ex) => mapOf(ex.response).status === mapOf(ep.response).status)

// An example value without the fields its shape marks optional, at any depth. Why: a set-up runs on an empty store, where an
// optional field may name something that is not there yet (parent_id of a comment) and turn a right design's 201 into a 404.
function requiredOnly(shape, value) {
  const s = mapOf(shape)
  if (Array.isArray(value)) return value.map((v) => requiredOnly(s.items, v))
  if (!value || typeof value !== 'object') return value
  const fields = mapOf(s.fields)
  return Object.fromEntries(Object.entries(value).filter(([k]) => !mapOf(fields[k]).optional).map(([k, v]) => [k, requiredOnly(fields[k], v)]))
}

// The endpoint whose success response always names `param`, and a success example of it. Why never an optional field: a right
// design may leave it out (no agent online), and the set-up would then have no value to take.
// Why one without path parameters first: its own example then needs nothing stored, so one step makes the value. Else a
// create under another thing (POST /shows/{show_id}/bookings makes a booking_id) is sent with its example's own path
// values; never a GET, which needs its thing stored first, and never one that needs `param` itself.
function producerFor(ep, param, endpoints) {
  const made = endpoints
    .filter((other) => {
      const field = mapOf(mapOf(mapOf(other.response).body).fields)[param]
      return other !== ep && field && !field.optional
    })
    .map((other) => ({ ep: other, ex: successExamples(other)[0] }))
    .filter((p) => p.ex)
  return made.find((p) => !pathParams(p.ep).length) ||
    made.find((p) => p.ep.method !== 'GET' && !pathParams(p.ep).includes(param) && pathParams(p.ep).every((q) => mapOf(mapOf(p.ex.request).path)[q] !== undefined)) ||
    // Why a PUT on the same path last: PUT /matches/{id}/score is what makes GET /matches/{id}/score answer, though the id is
    // in its path, not one it makes
    made.find((p) => ep.method === 'GET' && p.ep.method === 'PUT' && p.ep.path === ep.path) || null
}

// The set-up steps and the send of one example's request. `values` overrides path values (a broken parameter).
function requestOf(ep, ex, endpoints, values = {}) {
  const req = mapOf(ex.request)
  const pathValues = mapOf(req.path)
  const setup = []
  // Why one step per producer: two parameters made by the same create come from the same response
  const byProducer = new Map()
  let path = ep.path
  for (const p of pathParams(ep)) {
    let value
    const producer = p in values ? null : producerFor(ep, p, endpoints)
    if (producer) {
      let step = byProducer.get(producer.ep)
      if (!step) {
        const preq = mapOf(producer.ex.request)
        const own = mapOf(preq.path)
        const to = pathParams(producer.ep).reduce((at, q) => at.replace(`{${q}}`, literal(own[q])), producer.ep.path)
        step = { send: `${producer.ep.method} ${to}`, expect: { status: producer.ep.response.status, body: {} } }
        // Why only here: the request under test keeps its optional fields, the step that only makes a record drops them
        const shape = mapOf(producer.ep.request)
        if (preq.body !== undefined) step.body = requiredOnly(shape.body, preq.body)
        if (preq.query !== undefined) step.query = requiredOnly({ fields: shape.query }, preq.query)
        byProducer.set(producer.ep, step)
        setup.push(step)
      }
      step.expect.body[p] = `$${captureName(p)}`
      value = `$${captureName(p)}`
    } else value = literal(p in values ? values[p] : pathValues[p])
    path = path.replace(`{${p}}`, value)
  }
  const send = { send: `${ep.method} ${path}` }
  if (req.body !== undefined) send.body = req.body
  if (req.query !== undefined) send.query = req.query
  return { setup, send }
}

// ---- L-G01 ---------------------------------------------------------------------------------------------------------

// One row per success example of each endpoint. Why every success example and not one: each shows a different case
// of the same response (with and without an optional field), and each must have the described shape.
function exampleRows(endpoints, index, visibleRows) {
  const rows = []
  for (const ep of endpoints) {
    const examples = successExamples(ep)
    if (!examples.length) {
      rows.push({ skip: 'the description has no success example for this endpoint', row: generic('L-G01', `${key(ep)} answers its example`, ep, key(ep)) })
      continue
    }
    examples.forEach((ex, i) => {
      const status = ep.response.status
      const row = generic('L-G01', `${key(ep)} answers its example${ex.name ? ` (${ex.name})` : ''}`, ep, `${key(ep)} example ${i + 1}`)
      const made = storedRow(ep, endpoints, index, visibleRows)
      if (made) {
        row.steps = [...made.steps.slice(0, -1), { ...made.steps[made.steps.length - 1], expect: { status } }]
        row.from = made.from
      } else {
        const { setup, send } = requestOf(ep, ex, endpoints)
        row.steps = [...setup, { ...send, expect: { status } }]
      }
      // Why no check without a body: a response with no body (204) is judged by its status alone
      if (ep.response.body) row.check = { name: 'matches_schema', params: { shape: ep.response.body, status } }
      rows.push({ row })
    })
  }
  return rows
}

// For an example that needs something stored which the description cannot make (a path value no endpoint returns, on an
// endpoint with a 404 for an unknown one): the steps of the first visible test that gets the success answer, or null.
// Why the test's own request too: its set-up stored the thing under the test's names, not the example's
function storedRow(ep, endpoints, index, visibleRows) {
  const lists404 = (ep.errors || []).some((e) => e.status === 404)
  if (!lists404 || pathParams(ep).every((p) => producerFor(ep, p, endpoints))) return null
  return visibleTestRow(ep, { status: ep.response.status }, index, visibleRows)
}

// ---- L-G02 ---------------------------------------------------------------------------------------------------------

// A value that breaks one limit of `shape`, starting from `base` (the example's valid value), or null.
// Why one limit and a value close to the example: only the field under test is wrong, so only its error can be the
// answer, whatever order the reader's checks run in. Why the pattern first: it changes one character and keeps the
// length, so no length rule fires instead.
function breakValue(shape, base, inPath) {
  if (shape.type === 'string') {
    const start = typeof base === 'string' && base ? base : 'a'.repeat(Math.max(shape.min_length || 1, 1))
    if (typeof shape.pattern === 'string') {
      const re = new RegExp(shape.pattern)
      // Why these characters: they are safe in a URL path and outside the usual "letters and digits" patterns
      for (const ch of ['-', '_', '.', '~', '!']) {
        const v = ch + start.slice(1)
        if (!re.test(v)) return v
      }
    }
    if (shape.min_length > 0 && !(inPath && shape.min_length === 1)) return start.slice(0, shape.min_length - 1)
    // Why a cap: a limit of megabytes would make a request no handler should ever be sent to prove a point
    if (typeof shape.max_length === 'number' && shape.max_length < 10_000) return start.padEnd(shape.max_length + 1, start.slice(-1) || 'a')
    if (Array.isArray(shape.enum)) return `x${shape.enum.join('')}`
    return null
  }
  if (shape.type === 'integer' || shape.type === 'number') {
    if (typeof shape.min === 'number') return shape.type === 'integer' ? Math.ceil(shape.min) - 1 : shape.min - 1
    if (typeof shape.max === 'number') return shape.type === 'integer' ? Math.floor(shape.max) + 1 : shape.max + 1
  }
  return null
}

// Does the error's `when` name the field? Why words: "the alias is not ..." names `alias`, "expires_in_days is ..."
// names `expires_in_days`; a field's name or its words separated by spaces, as whole words, any case.
function names(when, field) {
  const words = [field, field.replace(/_/g, ' ')].map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  return words.some((w) => new RegExp(`(^|[^A-Za-z0-9_])${w}([^A-Za-z0-9_]|$)`, 'i').test(when))
}

// Source (1): a 400 caused by breaking a named field's limit, or null.
function limitRow(ep, error, endpoints) {
  if (error.status !== 400) return null
  const base = successExamples(ep)[0] || (ep.examples || [])[0]
  if (!base) return null
  const req = mapOf(ep.request)
  const baseReq = mapOf(base.request)
  const fields = [
    ...Object.entries(mapOf(req.path_params)).map(([name, shape]) => ({ where: 'path', name, shape, base: mapOf(baseReq.path)[name] })),
    ...Object.entries(mapOf(req.query)).map(([name, shape]) => ({ where: 'query', name, shape, base: mapOf(baseReq.query)[name] })),
    ...Object.entries(mapOf(mapOf(req.body).fields)).map(([name, shape]) => ({ where: 'body', name, shape, base: mapOf(baseReq.body)[name] })),
  ]
  for (const f of fields) {
    if (!names(String(error.when || ''), f.name)) continue
    const broken = breakValue(mapOf(f.shape), f.base, f.where === 'path')
    if (broken === null) continue
    const { setup, send } = requestOf(ep, base, endpoints, f.where === 'path' ? { [f.name]: broken } : {})
    if (f.where === 'body') send.body = { ...mapOf(send.body), [f.name]: broken }
    if (f.where === 'query') send.query = { ...mapOf(send.query), [f.name]: String(broken) }
    return { steps: [...setup, { ...send, expect: { status: 400, body: { error: error.code } } }], from: `${f.name} breaks its limit` }
  }
  return null
}

// Source (2): the set-up and step of the first visible test that expects exactly this answer (an error's status and code,
// or a success status alone), or null.
// Why no at_once in the set-up: a race has no one order, so it cannot set up the state one request needs.
function visibleTestRow(ep, error, index, visibleRows) {
  for (const test of visibleRows) {
    if (test.retired) continue
    for (let k = 0; k < test.steps.length; k++) {
      const s = test.steps[k]
      if (s.at_once) break
      if (!s.send || !s.expect || s.expect.status !== error.status || (error.code && mapOf(s.expect.body).error !== error.code)) continue
      const space = s.send.indexOf(' ')
      const found = findEndpoint(index, s.send.slice(0, space), s.send.slice(space + 1))
      if (!found || found.raw !== ep) continue
      return { steps: test.steps.slice(0, k + 1), from: `set-up of ${test.id}` }
    }
  }
  return null
}

// One row per distinct listed error of each endpoint.
function errorRows(endpoints, index, visibleRows) {
  const rows = []
  for (const ep of endpoints) {
    const seen = new Set()
    for (const error of ep.errors || []) {
      const id = `${error.status} ${error.code}`
      if (seen.has(id)) continue
      seen.add(id)
      const row = generic('L-G02', `${key(ep)} gives ${error.status} ${error.code}`, ep, `${key(ep)} ${id}`)
      const made = limitRow(ep, error, endpoints) || visibleTestRow(ep, error, index, visibleRows)
      if (!made) {
        rows.push({ skip: 'no request in the description or the visible tests gives this error', row })
        continue
      }
      row.steps = made.steps
      row.from = made.from
      rows.push({ row })
    }
  }
  return rows
}

// A generated row's frame. Why `why` per id: every test says why it exists (23 section 7), generated ones too.
const WHY = Object.freeze({
  'L-G01': 'Each endpoint must answer its example with the status, fields and types of the description.',
  'L-G02': 'Each error the description lists must come back with its status and its code.',
})
// Why one frame for both ids: a generated row looks like a written one (kind, catches, steps), so it runs the same way
function generic(id, title, ep, label) {
  return { id, title, why: WHY[id], kind: 'example', catches: [], steps: [], case: label, endpoint: key(ep) }
}

// The endpoints in the form findEndpoint reads ({ method, segments }), each with its raw description as `raw`.
// Why built once by the caller: the suite and the step model match every send against the same list.
const endpointIndex = (endpoints) => endpoints.map((e) => ({ method: e.method, path: e.path, segments: e.path.split('/').slice(1), raw: e }))

// The stage-3 rows for a problem: [{ row, skip? }]. `problem` is problem.yaml's data; `visibleRows` the raw rows of
// tests.visible.yaml; `index` is endpointIndex of its endpoints.
function shapeRows(problem, visibleRows, index) {
  const endpoints = Array.isArray(mapOf(problem).endpoints) ? problem.endpoints : []
  return [...exampleRows(endpoints, index, visibleRows), ...errorRows(endpoints, index, visibleRows)]
}

module.exports = { shapeRows, endpointIndex, breakValue, names, producerFor }
