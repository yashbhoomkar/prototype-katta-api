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
  if (shape.type === 'integer' || shape.type === 'number') return typeof value === 'number' && value >= (shape.min ?? -Infinity) && value <= (shape.max ?? Infinity)
  return shape.type === 'boolean' ? typeof value === 'boolean' : false
}

// The valid values of one body field: the description's examples, the smallest value, spare names.
// Why the smallest number: it is the one a clock move can pass (an expiry of one day)
function validPool(shape, examples) {
  const spare = shape.type === 'string' ? shape.enum || SPARE : shape.type === 'boolean' ? [true, false] : [shape.min ?? 1, (shape.min ?? 1) + 1]
  const out = []
  for (const v of [...(shape.type === 'string' ? [] : spare.slice(0, 1)), ...examples, ...spare]) {
    if (out.length < POOL_SIZE && fits(shape, v) && !out.includes(v)) out.push(v)
  }
  return out
}

// Values that break one limit each. Why both ends: a design may check only one of them
function brokenPool(shape, base) {
  const out = [breakValue(shape, base, false)]
  if (shape.type === 'string') {
    if (shape.min_length > 1) out.push('a'.repeat(shape.min_length - 1))
    if (shape.max_length < 10_000) out.push('a'.repeat(shape.max_length + 1))
  } else {
    if (typeof shape.min === 'number') out.push(shape.min - 1)
    if (typeof shape.max === 'number') out.push(shape.max + 1)
  }
  return [...new Set(out)].filter((v) => v !== null && v !== undefined && !fits(shape, v))
}

// The endpoints with their value pools, made once per problem. Why once: every sequence draws from the same pools
function model(endpoints) {
  const eps = endpoints.map((e) => e.raw)
  const fields = (ep) => Object.entries((ep.request && ep.request.body && ep.request.body.fields) || {}).map(([name, shape]) => {
    const valid = validPool(shape, (ep.examples || []).map((x) => x.request && x.request.body && x.request.body[name]))
    return { name, shape, valid, broken: brokenPool(shape, valid[0]) }
  })
  const writes = eps.filter((e) => e.method !== 'GET').map((ep) => ({ ep, fields: fields(ep) }))
  // Why the written strings as path values too: a name the caller chose (an alias) names the thing that was made
  const names = [...new Set(writes.flatMap((w) => w.fields.flatMap((f) => f.valid)).filter((v) => typeof v === 'string'))]
  const reads = eps.filter((e) => e.method === 'GET').map((ep) => ({ ep, fields: [] }))
  const params = new Set(eps.flatMap((e) => Object.keys((e.request && e.request.path_params) || {})))
  return { writes, reads, names, params }
}

// The values a path may take: made by a write of this sequence, chosen by a caller, never made, or malformed.
// Why malformed values are URL-safe only: a path segment must stay one segment
function pathValue(rnd, ep, param, shape, made, names) {
  const roll = rnd()
  const named = names.filter((v) => fits(shape, v))
  if (roll < 0.5 && made[param] && made[param].length) return `$${pick(rnd, made[param])}`
  if (roll < 0.75 && named.length) return pick(rnd, named)
  const examples = (ep.examples || []).map((x) => x.request && x.request.path && x.request.path[param]).filter((v) => v !== undefined)
  if (roll < 0.9 && examples.length) return encodeURIComponent(String(pick(rnd, examples)))
  const broken = brokenPool(shape, examples[0]).filter((v) => /^[A-Za-z0-9_.~-]+$/.test(String(v)) && String(v).length < 100)
  return broken.length ? pick(rnd, broken) : encodeURIComponent(String(examples[0] ?? 'none'))
}

// One request of a sequence. `made` collects the captures of path values that writes return.
function sendStep(rnd, problem, { ep, fields }, made, n, allValid) {
  const path = ep.path.replace(/\{([^}]+)\}/g, (_, p) => pathValue(rnd, ep, p, ep.request.path_params[p], made, problem.names))
  const body = {}
  const bad = !allValid && rnd() < BAD_FIELD_SHARE ? pick(rnd, fields.filter((f) => f.broken.length)) : undefined
  for (const f of fields) {
    if (f === bad) body[f.name] = pick(rnd, f.broken)
    // Why half: an optional field changes what the endpoint does (a name, an expiry)
    else if ((!f.shape.optional || rnd() < 0.5) && f.valid.length) body[f.name] = pick(rnd, f.valid)
  }
  const captures = []
  const returned = (ep.response && ep.response.body && ep.response.body.fields) || {}
  for (const p of problem.params) {
    if (ep.method === 'GET' || bad || !returned[p]) continue
    const name = `s_${p.toLowerCase().replace(/[^a-z0-9_]/g, '_')}_${n}`
    captures.push({ name, path: [p] })
    ;(made[p] = made[p] || []).push(name)
  }
  return {
    type: 'send', method: ep.method, path, ...(fields.length ? { body } : {}), expect: null, expectAny: null, captures,
    // Why skippable: a refused write captures nothing, and a later request for its value is then simply not sent
    skipUnbound: true, endpoint: `${ep.method} ${ep.path}`,
  }
}

module.exports = {
  id: 'model_sequences',
  // Why open: the rows of this kind are generated here, never written in a test file (tests.schema.json allows three kinds)
  paramsSchema: { type: 'object' },
  generate({ endpoints, settings, seed, hasModel }) {
    // Why skipped without the model: it is server-only (23 section 2), so the browser cannot judge these
    if (!hasModel) return [{ visibility: 'hidden', runs: [], skip: 'checked on Submit' }]
    const problem = model(endpoints)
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
