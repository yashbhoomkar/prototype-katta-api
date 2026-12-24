// TestKind `model_sequences` (23-LLD-JUDGE-PLAN.md section 7.1, L-G11): seeded request sequences made from the
// endpoint shapes; every response is compared with the behaviour model (check `matches_model`).
// Why nothing here names a problem: endpoints, fields, limits and examples all come from the description, so the same
// generator serves every problem. A code the reader picks is captured and reused, never compared literally.
'use strict'

const { runTest } = require('../run')
const { advanceMs, pythonSteps } = require('../steps')
const { breakValue } = require('../../contract/shapes')

// Why these shares, Claude's choice, owner to confirm: enough writes that reads find something, enough clock moves to
// reach an expiry, and a small share of bad input so each listed 400 is met now and then
const ADVANCE_SHARE = 0.2
const WRITE_SHARE = 0.5
const BAD_FIELD_SHARE = 0.2
// Why a small pool per field: two writes must often ask for the same name, or "taken" is never reached
const POOL_SIZE = 3
// Why these spare strings: letters and digits fit the usual name patterns and are unlikely to be in an example
const SPARE = Object.freeze(['abcd', 'k7q2', 'promo1'])

// A small seeded generator (mulberry32 over a hash of `seed`). Why not Math.random: same seed, same result
function seeded(seed) {
  let a = 0
  for (const c of String(seed)) a = Math.imul(a ^ c.charCodeAt(0), 2654435761) >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// Why one helper: every choice the generator makes is "one of these"
const pick = (rnd, list) => list[Math.floor(rnd() * list.length)]

// Does `value` keep the limits of `shape`? Why: an example of an error carries an invalid value, which is not "valid"
function fits(shape, value) {
  if (shape.type === 'string') {
    return typeof value === 'string' && value.length >= (shape.min_length || 0) && value.length <= (shape.max_length ?? Infinity)
      && (!shape.pattern || new RegExp(shape.pattern).test(value)) && (!shape.enum || shape.enum.includes(value))
  }
  if (shape.type === 'integer' || shape.type === 'number') {
    return typeof value === 'number' && (shape.type === 'number' || Number.isInteger(value)) && value >= (shape.min ?? -Infinity) && value <= (shape.max ?? Infinity)
  }
  if (shape.type === 'list') {
    return Array.isArray(value) && value.length >= (shape.min_items || 0) && value.length <= (shape.max_items ?? Infinity)
      && value.every((v) => fits(shape.items || {}, v))
  }
  if (shape.type === 'object') {
    return !!value && typeof value === 'object' && !Array.isArray(value)
      && Object.entries(shape.fields || {}).every(([name, sub]) => (value[name] === undefined ? !!sub.optional : fits(sub, value[name])))
  }
  if (shape.type === 'null') return value === null
  return shape.type === 'boolean' && typeof value === 'boolean'
}

// The first POOL_SIZE different candidates that fit. Why by their JSON: two equal lists or objects are one value
function poolOf(shape, candidates) {
  const out = new Map()
  for (const v of candidates) if (out.size < POOL_SIZE && v !== undefined && fits(shape, v)) out.set(JSON.stringify(v), v)
  return [...out.values()]
}

// Lists made from the item shape: the smallest allowed, one longer, and the empty one. Why from a pool of items: a
// name written into a list should be one a later read asks for
function builtLists(shape, examples) {
  const items = validPool(shape.items || {}, examples.filter(Array.isArray).flat())
  if (!items.length) return [[]]
  const of = (n, from) => Array.from({ length: n }, (_, i) => items[(from + i) % items.length])
  const least = Math.max(shape.min_items || 0, 1)
  return [of(least, 0), of(least + 1, 1), []]
}

// Objects made field by field: the required fields only, and every field. Why none without a value for a required one:
// there is then no valid object at all
function builtObjects(shape, examples) {
  const fields = Object.entries(shape.fields || {}).map(([name, sub]) => [name, sub, validPool(sub, examples.map((x) => x && x[name]))])
  if (fields.some(([, sub, pool]) => !sub.optional && !pool.length)) return []
  const build = (k, all) => Object.fromEntries(fields.filter(([, sub, pool]) => pool.length && (all || !sub.optional)).map(([name, , pool]) => [name, pool[k % pool.length]]))
  return [build(0, false), build(1, true)]
}

// The valid values of one field: the description's examples, then values made from its shape.
// Why the smallest number first: it is the one a clock move can pass (an expiry of one day)
function validPool(shape, examples) {
  if (shape.type === 'list') return poolOf(shape, [...examples, ...builtLists(shape, examples)])
  if (shape.type === 'object') return poolOf(shape, [...examples, ...builtObjects(shape, examples)])
  if (shape.type === 'string') {
    // Why the padded ones: a field with a long minimum needs a value even without an example
    const long = shape.min_length > 0 ? ['a', '1'].map((c) => c.repeat(shape.min_length)) : []
    return poolOf(shape, [...examples, ...(shape.enum || [...SPARE, ...long])])
  }
  if (shape.type === 'boolean') return poolOf(shape, [...examples, true, false])
  if (shape.type === 'null') return [null]
  const low = shape.min ?? Math.min(1, shape.max ?? 1)
  return poolOf(shape, [low, ...examples, low + 1, shape.max])
}

// Values that break one limit each. Why both ends: a design may check only one of them
function brokenPool(shape, base) {
  const out = [breakValue(shape, base, false)]
  if (shape.type === 'string') {
    if (shape.min_length > 1) out.push('a'.repeat(shape.min_length - 1))
    if (shape.max_length < 10_000) out.push('a'.repeat(shape.max_length + 1))
  } else if (shape.type === 'list') {
    if (shape.min_items > 0) out.push((base || []).slice(0, shape.min_items - 1))
    if (shape.max_items < 1_000 && base && base.length) out.push(Array.from({ length: shape.max_items + 1 }, () => base[0]))
  } else {
    if (typeof shape.min === 'number') out.push(shape.min - 1)
    if (typeof shape.max === 'number') out.push(shape.max + 1)
  }
  return [...new Set(out)].filter((v) => v !== null && v !== undefined && !fits(shape, v))
}

// Is `shape` an enum whose breaking the endpoint gives no answer for? Why 400 or 422: without a listed refusal of a
// malformed request, the answer to a value outside the enum depends on which check a handler runs first (a missing
// thing's 404, a state's 409), so a right design could be failed for its order
const unanswered = (ep, shape) => Array.isArray(shape.enum) && !(ep.errors || []).some((e) => e.status === 400 || e.status === 422)

// The endpoints with their value pools, made once per problem. Why once: every sequence draws from the same pools.
// Why `errors`: a required field with no valid value makes every request malformed, so the problem must not load
function model(endpoints, errors) {
  const eps = endpoints.map((e) => e.raw)
  // Why one reader for body and query: both are named fields with a shape and examples
  const fields = (ep, part, shapes) => Object.entries(shapes || {}).map(([name, shape]) => {
    const valid = validPool(shape, (ep.examples || []).map((x) => x.request && x.request[part] && x.request[part][name]).filter((v) => v !== undefined))
    if (!valid.length && !shape.optional) errors.push(`L-G11: ${ep.method} ${ep.path}: no valid value can be made for the required ${part} field ${name}; give an example of it in problem.yaml`)
    // Why the whole pool: any value that breaks a length or pattern of an enum string is outside the enum too.
    // Lists and objects need no such rule: their broken values change the size only and keep valid elements
    return { name, shape, valid, broken: unanswered(ep, shape) ? [] : brokenPool(shape, valid[0]) }
  })
  const all = eps.map((ep) => ({ ep, body: fields(ep, 'body', ep.request && ep.request.body && ep.request.body.fields), query: fields(ep, 'query', ep.request && ep.request.query) }))
  const writes = all.filter((e) => e.ep.method !== 'GET')
  // Why the written strings as path values too: a name the caller chose (an alias) names the thing that was made
  const names = [...new Set(writes.flatMap((w) => [...w.body, ...w.query].flatMap((f) => f.valid)).filter((v) => typeof v === 'string'))]
  const reads = all.filter((e) => e.ep.method === 'GET')
  const params = new Set(eps.flatMap((e) => Object.keys((e.request && e.request.path_params) || {})))
  return { writes, reads, names, params }
}

// The values a path may take: made by a write of this sequence, chosen by a caller, never made, or malformed.
// Why encoded: a path segment must stay one segment, and "$" would read as a capture.
// Why malformed values are URL-safe only: they are sent as they are
function pathValue(rnd, ep, param, shape, made, names) {
  const roll = rnd()
  const named = names.filter((v) => fits(shape, v))
  if (roll < 0.5 && made[param] && made[param].length) return `$${pick(rnd, made[param])}`
  if (roll < 0.75 && named.length) return encodeURIComponent(pick(rnd, named))
  const closed = unanswered(ep, shape)
  // Why filtered when closed: an example of another error (a 404) may carry a value outside the enum
  const examples = (ep.examples || []).map((x) => x.request && x.request.path && x.request.path[param]).filter((v) => v !== undefined && (!closed || shape.enum.includes(v)))
  if (roll < 0.9 && examples.length) return encodeURIComponent(String(pick(rnd, examples)))
  const broken = closed ? [] : brokenPool(shape, examples[0]).filter((v) => /^[A-Za-z0-9_.~-]+$/.test(String(v)) && String(v).length < 100)
  // Why the enum's first value when closed: 'none' would itself be outside the enum
  return broken.length ? pick(rnd, broken) : encodeURIComponent(String(examples[0] ?? (closed ? shape.enum[0] : 'none')))
}

// The values of one request's named fields, with `bad` given a broken one.
function valuesOf(rnd, list, bad) {
  const out = {}
  for (const f of list) {
    if (f === bad) out[f.name] = pick(rnd, f.broken)
    // Why half: an optional field changes what the endpoint does (a name, an expiry)
    else if ((!f.shape.optional || rnd() < 0.5) && f.valid.length) out[f.name] = pick(rnd, f.valid)
  }
  return out
}

// One request of a sequence. `made` collects the captures of path values that writes return.
function sendStep(rnd, problem, { ep, body, query }, made, n, allValid) {
  const path = ep.path.replace(/\{([^}]+)\}/g, (_, p) => pathValue(rnd, ep, p, ep.request.path_params[p], made, problem.names))
  const bad = !allValid && rnd() < BAD_FIELD_SHARE ? pick(rnd, [...body, ...query].filter((f) => f.broken.length)) : undefined
  const sent = valuesOf(rnd, body, bad)
  const asked = valuesOf(rnd, query, bad)
  // Why text for a broken query value, as contract/shapes.js sends it: a query string carries text
  if (bad && query.includes(bad)) asked[bad.name] = String(asked[bad.name])
  // Why: a query field that names a made thing (?code=) should often name one this sequence made
  for (const f of query) if (f !== bad && f.name in asked && made[f.name] && made[f.name].length && rnd() < 0.5) asked[f.name] = `$${pick(rnd, made[f.name])}`
  const captures = []
  const returned = (ep.response && ep.response.body && ep.response.body.fields) || {}
  for (const p of problem.params) {
    if (ep.method === 'GET' || bad || !returned[p]) continue
    const name = `s_${p.toLowerCase().replace(/[^a-z0-9_]/g, '_')}_${n}`
    captures.push({ name, path: [p] })
    ;(made[p] = made[p] || []).push(name)
  }
  return {
    type: 'send', method: ep.method, path, ...(body.length ? { body: sent } : {}), ...(Object.keys(asked).length ? { query: asked } : {}),
    expect: null, expectAny: null, captures,
    // Why skippable: a refused write captures nothing, and a later request for its value is then simply not sent
    skipUnbound: true, endpoint: `${ep.method} ${ep.path}`,
  }
}

module.exports = {
  id: 'model_sequences',
  // Why open: the rows of this kind are generated here, never written in a test file (tests.schema.json allows three kinds)
  paramsSchema: { type: 'object' },
  generate({ endpoints, settings, seed, hasModel, errors }) {
    // Why skipped without the model: it is server-only (23 section 2), so the browser cannot judge these
    if (!hasModel) return [{ visibility: 'hidden', runs: [], skip: 'checked on Submit' }]
    const problem = model(endpoints, errors)
    const advances = settings.advances.map(advanceMs)
    const runs = []
    for (let s = 0; s < settings.sequences && problem.writes.length; s++) {
      const rnd = seeded(`${seed}:L-G11:${s}`)
      const made = {}
      const steps = []
      for (let n = 0; n < settings.steps_per_sequence; n++) {
        const roll = rnd()
        // Why a valid write first: a sequence over an empty service only proves the 404s
        if (n && roll < ADVANCE_SHARE && advances.length) steps.push({ type: 'advance', ms: pick(rnd, advances) })
        else steps.push(sendStep(rnd, problem, pick(rnd, !n || roll < ADVANCE_SHARE + WRITE_SHARE || !problem.reads.length ? problem.writes : problem.reads), made, n, !n))
      }
      runs.push({ id: 'L-G11', steps, atOnceIndex: null, lastSendIndex: null, check: { name: 'matches_model', params: {} }, python: pythonSteps(steps), endpoints: [...new Set(steps.map((x) => x.endpoint).filter(Boolean))] })
    }
    return [{ visibility: 'hidden', runs, none: 'the description has no writing endpoint' }]
  },
  // Why the shared runner: every kind runs its steps the same way (23 section 10, L)
  run: runTest,
}
