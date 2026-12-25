'use strict'
// Why this file exists: the judge needs one object that says what the problem asks (endpoints, callers, traffic, targets, data,
// skew, caps) and what the HLD judge counts for it (work per request, hidden numbers, per-problem test settings). Those come
// from two files: problem.yaml, which neither judge owns, and <slug>/hld/hld.yaml, which only this judge reads (22 section 3).
// This module reads each as parsed data, checks what it relies on (the JSON schemas and scripts/check-problem.js check the
// rest in CI) and checks the two files against each other, which no single-file schema can.
const { problemList } = require('./errors')
const { deepFreeze } = require('./freeze')
const { ROLES } = require('./capacity')

// Why a tolerance: shares are written as decimals (0.99 + 0.01); the same tolerance as scripts/check-problem.js
const SHARE_EPSILON = 1e-6
// Why rounded: 4000 x 0.99 is not exactly 3960 in floating point, and a rate that differs in the 13th digit would make
// "same input, same output" tests fragile; 12 decimals is far below anything a traffic number means.
const r12 = (x) => Math.round(x * 1e12) / 1e12
// Why: a hidden number named `<role>_hit_ratio` belongs to that role, so a cost row can follow it only when the drawing has a
// part of that role on the path (costs/). The loader checks the name once, here.
const HIT_RATIO_RE = /^([a-z_]+)_hit_ratio$/
// Why these take no `or`: a cache or CDN row is an improvement that a drawing may lack, and `server` is the serving part itself,
// so for none of them can another kind of part "do this work instead"
const NO_ALTERNATIVE = new Set(['server', 'cache', 'cdn'])
// Why these two may not be `later`: the serving part and the CDN in front of it are what the caller waits for
const NEVER_LATER = new Set(['server', 'cdn'])
// Why these: later work is taken off a queue, topic or stream by a worker, a function or a pipeline; all other later work is passed on by them
const READER_ROLES = new Set(['worker', 'function', 'pipeline'])
// Why one name in one place: the memory the hot set needs, a hidden number that costs/ reads to shrink the cache's hit ratio
const HOT_SET = 'cache_hot_set_gb'

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const isNum = (v) => typeof v === 'number' && Number.isFinite(v)

function endpointKey(e) {
  return `${e.method} ${e.path}`
}

// Why separate readers for the two files: each is checked and reported on its own (invalid_problem or invalid_hld), so the
// author knows which file to open.
function readProblem(doc, problems) {
  const out = { slug: null, version: null, title: null, callers: [], endpoints: [], traffic: null, data: null, keySkew: null, targets: null, caps: null }
  if (!isObject(doc)) {
    problems.add('(problem.yaml)', 'expected an object')
    return out
  }
  if (!Number.isInteger(doc.version) || doc.version < 1) problems.add('version', 'expected a whole number from 1')
  else out.version = doc.version
  if (typeof doc.slug !== 'string' || doc.slug === '') problems.add('slug', 'expected text')
  else out.slug = doc.slug
  out.title = typeof doc.title === 'string' ? doc.title : null

  if (!Array.isArray(doc.callers) || doc.callers.length === 0) problems.add('callers', 'expected a non-empty list')
  else {
    const seen = new Set()
    for (const [i, c] of doc.callers.entries()) {
      if (!isObject(c) || typeof c.id !== 'string' || c.id === '') problems.add(`callers[${i}].id`, 'expected text')
      else if (seen.has(c.id)) problems.add(`callers[${i}].id`, `"${c.id}" is used twice`)
      else {
        seen.add(c.id)
        out.callers.push({ id: c.id, name: typeof c.name === 'string' ? c.name : c.id })
      }
    }
  }

  const peak = doc.traffic?.peak_rps
  if (!isNum(peak) || peak <= 0) problems.add('traffic.peak_rps', 'expected a number above 0')
  else out.traffic = { peakRps: peak }

  const callerIds = new Set(out.callers.map((c) => c.id))
  if (!Array.isArray(doc.endpoints) || doc.endpoints.length === 0) problems.add('endpoints', 'expected a non-empty list')
  else {
    const keys = new Set()
    let shareSum = 0
    for (const [i, e] of doc.endpoints.entries()) {
      const w = `endpoints[${i}]`
      if (!isObject(e) || typeof e.method !== 'string' || typeof e.path !== 'string') {
        problems.add(w, 'expected an endpoint with method and path')
        continue
      }
      const key = endpointKey(e)
      if (keys.has(key)) problems.add(w, `"${key}" is listed twice`)
      keys.add(key)
      if (!Array.isArray(e.called_by) || e.called_by.length === 0) problems.add(`${w}.called_by`, 'expected a non-empty list of caller ids')
      else for (const id of e.called_by) if (!callerIds.has(id)) problems.add(`${w}.called_by`, `"${id}" is not one of the callers`)
      if (!isNum(e.traffic_share) || e.traffic_share <= 0 || e.traffic_share > 1) problems.add(`${w}.traffic_share`, 'expected a number above 0 and at most 1')
      else shareSum += e.traffic_share
      if (!isNum(e.target?.p99_ms) || e.target.p99_ms <= 0) problems.add(`${w}.target.p99_ms`, 'expected a number above 0')
      out.endpoints.push({
        key,
        title: typeof e.title === 'string' ? e.title : key,
        method: e.method,
        path: e.path,
        calledBy: Array.isArray(e.called_by) ? [...e.called_by] : [],
        trafficShare: e.traffic_share,
        // Why computed here: every later step needs the endpoint's own peak rate, and only this module knows both numbers
        peakRps: out.traffic && isNum(e.traffic_share) ? r12(out.traffic.peakRps * e.traffic_share) : 0,
        p99Ms: e.target?.p99_ms,
        safeToRetry: e.safe_to_retry === true,
      })
    }
    if (Math.abs(shareSum - 1) > SHARE_EPSILON) problems.add('endpoints', `traffic shares add up to ${r12(shareSum)}, not 1`)
  }

  const d = doc.data
  if (!isObject(d) || !Number.isInteger(d.horizon_days) || d.horizon_days < 1 || !Array.isArray(d.entities) || d.entities.length === 0) {
    problems.add('data', 'expected horizon_days (a whole number from 1) and a non-empty entities list')
  } else {
    out.data = {
      horizonDays: d.horizon_days,
      entities: d.entities.map((e, i) => {
        if (!isNum(e?.record_bytes) || !isNum(e?.initial_records) || !isNum(e?.growth_per_day)) problems.add(`data.entities[${i}]`, 'expected record_bytes, initial_records and growth_per_day as numbers')
        return { name: e?.name, recordBytes: e?.record_bytes, initialRecords: e?.initial_records, growthPerDay: e?.growth_per_day }
      }),
    }
  }

  const s = doc.key_skew
  if (!isNum(s?.top_fraction) || !isNum(s?.top_share)) problems.add('key_skew', 'expected top_fraction and top_share as numbers')
  else out.keySkew = { topFraction: s.top_fraction, topShare: s.top_share }

  const t = doc.targets
  if (!isNum(t?.max_error_rate) || !isNum(t?.recover_within_s)) problems.add('targets', 'expected max_error_rate and recover_within_s as numbers')
  else out.targets = { maxErrorRate: t.max_error_rate, recoverWithinS: t.recover_within_s, queueDrainWithinS: isNum(t.queue_drain_within_s) ? t.queue_drain_within_s : null }

  const c = doc.caps
  if (!isObject(c) || !['copies', 'replicas', 'nodes', 'shards'].every((k) => Number.isInteger(c[k]))) problems.add('caps', 'expected whole numbers for copies, replicas, nodes and shards')
  else out.caps = { copies: c.copies, replicas: c.replicas, nodes: c.nodes, shards: c.shards, parts: Number.isInteger(c.parts) ? c.parts : null }
  return out
}

// Why its own function and these checks: a misspelt or useless alternative would be skipped by the costs step without a word,
// and the drawing it was written to accept would fail. The schema cannot say "not the row's own role", so this does.
function readAlternatives(row, where, problems) {
  if (NO_ALTERNATIVE.has(row.role)) return problems.add(`${where}.or`, `a ${row.role} row takes no alternative`)
  if (!Array.isArray(row.or) || row.or.length === 0) return problems.add(`${where}.or`, 'expected a non-empty list of roles')
  for (const [i, role] of row.or.entries()) {
    if (!ROLES.includes(role) || NO_ALTERNATIVE.has(role) || role === row.role || row.or.indexOf(role) !== i) {
      problems.add(`${where}.or[${i}]`, `expected another role than ${row.role}, not server, cache or cdn, and listed once`)
    }
  }
}

// Why this reader takes the endpoint keys: hld.yaml names endpoints as "METHOD path", and a key that matches nothing in
// problem.yaml would be silently ignored by the engine, so it is an error here.
function readHld(doc, endpoints, problems) {
  const out = { testsVersion: null, problemVersion: null, costs: [], balancerBytes: [], hidden: [], generic: [] }
  if (!isObject(doc)) {
    problems.add('(hld.yaml)', 'expected an object')
    return out
  }
  if (!Number.isInteger(doc.tests_version) || doc.tests_version < 1) problems.add('tests_version', 'expected a whole number from 1')
  else out.testsVersion = doc.tests_version
  out.problemVersion = Number.isInteger(doc.problem_version) ? doc.problem_version : null

  // hidden numbers first: cost rows refer to them by name
  const hiddenNames = new Set()
  if (doc.hidden !== undefined && !isObject(doc.hidden)) problems.add('hidden', 'expected a map of named numbers')
  else {
    for (const [name, h] of Object.entries(doc.hidden ?? {})) {
      if (!isObject(h) || !isNum(h.value) || typeof h.why !== 'string' || h.why === '') {
        problems.add(`hidden.${name}`, 'expected value (a number) and why (text)')
        continue
      }
      const m = HIT_RATIO_RE.exec(name)
      if (m && (h.value < 0 || h.value > 1)) problems.add(`hidden.${name}.value`, 'a hit ratio is from 0 to 1')
      // Why above 0: the judge divides the cache's memory by it
      if (name === HOT_SET && h.value <= 0) problems.add(`hidden.${name}.value`, 'expected a size in GB above 0')
      hiddenNames.add(name)
      out.hidden.push({ name, value: h.value, unit: typeof h.unit === 'string' ? h.unit : null, why: h.why })
    }
  }

  const known = new Set(endpoints.map((e) => e.key))
  if (!isObject(doc.costs) || Object.keys(doc.costs).length === 0) problems.add('costs', 'expected the work per request, by endpoint')
  else {
    for (const [key, rows] of Object.entries(doc.costs)) {
      if (!known.has(key)) problems.add(`costs["${key}"]`, 'is not an endpoint of problem.yaml')
      if (!Array.isArray(rows) || rows.length === 0) {
        problems.add(`costs["${key}"]`, 'expected a non-empty list of rows')
        continue
      }
      const parsed = []
      for (const [i, r] of rows.entries()) {
        const w = `costs["${key}"][${i}]`
        if (!isObject(r) || !ROLES.includes(r.role)) {
          problems.add(`${w}.role`, `expected one of ${ROLES.join(', ')}`)
          continue
        }
        if (typeof r.op !== 'string' || !/^[a-z][a-z0-9_]*$/.test(r.op)) problems.add(`${w}.op`, 'expected a lower-case name such as get')
        let count
        if (isNum(r.count) && r.count >= 0) count = { value: r.count, factor: null, complement: false }
        else if (isObject(r.count) && typeof r.count.factor === 'string') {
          if (!hiddenNames.has(r.count.factor)) problems.add(`${w}.count.factor`, `"${r.count.factor}" is not in hidden`)
          const times = r.count.times === undefined ? 1 : r.count.times
          if (!isNum(times) || times <= 0) problems.add(`${w}.count.times`, 'expected a number above 0')
          count = { value: times, factor: r.count.factor, complement: r.count.complement === true }
        } else {
          problems.add(`${w}.count`, 'expected a number, or { factor, times, complement }')
          continue
        }
        // Why checked here too: the engine divides by a unit size, so a size of 0 or text would give a wrong demand silently
        if (r.bytes !== undefined && (!Number.isInteger(r.bytes) || r.bytes < 1)) problems.add(`${w}.bytes`, 'expected a whole number from 1 (the size of the item one op moves)')
        if (r.or !== undefined) readAlternatives(r, w, problems)
        // Why refused loudly: a `later: "yes"` read as false would put slow work back into the request's time
        if (r.later !== undefined && typeof r.later !== 'boolean') problems.add(`${w}.later`, 'expected true or false')
        if (r.later === true && NEVER_LATER.has(r.role)) problems.add(`${w}.later`, `a ${r.role} row is always part of the request`)
        parsed.push({ role: r.role, op: r.op, count, note: typeof r.note === 'string' ? r.note : null, bytes: r.bytes ?? null, or: Array.isArray(r.or) ? [...r.or] : [], ...(r.later === true && { later: true }) })
      }
      // Why required: the engine holds later work back by what its readers can do, so there must be a row saying what they do
      const later = parsed.filter((r) => r.later)
      if (later.length > 0 && !later.some((r) => [r.role, ...r.or].some((x) => READER_ROLES.has(x)))) {
        problems.add(`costs["${key}"]`, 'has later rows but none for a worker or function (the part that reads the queue)')
      }
      out.costs.push({ endpoint: key, rows: parsed })
    }
    for (const k of known) if (!Object.hasOwn(doc.costs, k)) problems.add(`costs["${k}"]`, 'is missing: every endpoint needs its work per request')
  }

  // Why: a load balancer also fills up by bytes (the LLD judge counts them), so a problem with big bodies says how big
  // (request plus response). Checked here: an endpoint that does not exist would be ignored without a word
  if (doc.balancer_bytes !== undefined && !isObject(doc.balancer_bytes)) problems.add('balancer_bytes', 'expected a map of bytes by endpoint')
  else {
    for (const [key, bytes] of Object.entries(doc.balancer_bytes ?? {})) {
      if (!known.has(key)) problems.add(`balancer_bytes["${key}"]`, 'is not an endpoint of problem.yaml')
      else if (!Number.isInteger(bytes) || bytes < 1) problems.add(`balancer_bytes["${key}"]`, 'expected a whole number from 1')
      else out.balancerBytes.push({ endpoint: key, bytes })
    }
  }

  // Why: a CDN row means the endpoint can be answered at the edge, so the miss share needs its ratio (21 section 13, row 24);
  // asking for it here fails the problem when it loads, not mid-run
  const usesCdn = out.costs.some((c) => c.rows.some((r) => r.role === 'cdn'))
  if (usesCdn && !hiddenNames.has('cdn_hit_ratio')) problems.add('hidden.cdn_hit_ratio', 'is required because a cost row has the cdn role')

  if (doc.generic !== undefined && !isObject(doc.generic)) problems.add('generic', 'expected a map by test id')
  else {
    for (const [id, o] of Object.entries(doc.generic ?? {})) {
      if (!/^H-G[0-9]{2}$/.test(id) || !isObject(o) || typeof o.why !== 'string' || o.why === '') {
        problems.add(`generic.${id}`, 'expected a test id like H-G08 with a why')
        continue
      }
      out.generic.push({ id, why: o.why, skip: o.skip === true, settings: isObject(o.settings) ? { ...o.settings } : {} })
    }
  }
  return out
}

// Why: the ProblemSpec of 22 section 3, built from the two parsed files. Everything wrong is collected and thrown once. The
// result is frozen, with arrays (not maps keyed by author text) so a key such as "constructor" cannot collide with an object.
function buildProblemSpec(problemDoc, hldDoc) {
  const problemProblems = problemList('invalid_problem')
  const p = readProblem(problemDoc, problemProblems)
  problemProblems.throwIfAny()
  const hldProblems = problemList('invalid_hld')
  const h = readHld(hldDoc, p.endpoints, hldProblems)
  hldProblems.throwIfAny()
  return deepFreeze({ ...p, hld: h })
}

// Why small accessors: hidden numbers and costs are arrays (see above), and every later step needs them by name
function hiddenValue(spec, name) {
  const h = spec.hld.hidden.find((x) => x.name === name)
  return h === undefined ? null : h.value
}

function costRowsFor(spec, endpointKeyText) {
  const c = spec.hld.costs.find((x) => x.endpoint === endpointKeyText)
  return c === undefined ? [] : c.rows
}

// Why asked of the whole problem: only a problem with later work treats the parts behind a queue's reader as not part of the
// request; every other problem keeps the results it had
function hasLaterWork(spec) {
  return spec.hld.costs.some((c) => c.rows.some((r) => r.later))
}

module.exports = { buildProblemSpec, hiddenValue, costRowsFor, hasLaterWork, HIT_RATIO_RE, HOT_SET, r12 }
