'use strict'
// Why this file exists: 22 section 8 says "a test run: the runner takes a row, finds its kind in the registry, checks its parameters
// when the problem loads, not mid-run". This is that load-time step. It turns the three sources of tests (the shape rules, the
// generic.yaml rows with this problem's settings or skips from hld.yaml, and the problem's own visible and hidden rows) into one
// ordered plan of entries, and it refuses a bad row HERE, naming the field, so a typo never reaches the engine and never changes a
// verdict silently. It reads parsed data and does no file access, so it runs in the browser as well.
const { HldLoadError, problemList } = require('../load/errors')
const { GENERIC_RULES } = require('../shape')
const { KINDS } = require('./registry')
const { checkParams } = require('./params')
const { STAGE_INDEX, STAGE_OF_VERDICT } = require('../verdict')

const ID_GENERIC = /^H-G[0-9]{2}$/
const ID_SPECIFIC = /^H-S-[a-z0-9]+-[0-9]{2,}$/
const SHOWN = ['visible', 'hidden']
const ON_FAIL = Object.keys(STAGE_OF_VERDICT)

// Why a helper: YAML rows are untrusted, and "is a plain map" must exclude null and arrays in every settings check
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

// Why a helper: a setting such as `factor` belongs to the nested `fault` of a chaos row; a problem should be able to write
// `settings: { factor: 8 }` without knowing the nesting. Top-level names win; otherwise the one nested object that has the name.
function applySettings(kind, params, settings, where, problems) {
  const out = structuredClone(params)
  for (const [key, value] of Object.entries(settings)) {
    if (Object.hasOwn(kind.paramsSchema, key)) {
      out[key] = value
      continue
    }
    const holder = Object.entries(kind.paramsSchema).find(([, def]) => def.type === 'object' && Object.hasOwn(def.fields, key))
    if (holder) out[holder[0]] = { ...(out[holder[0]] ?? {}), [key]: value }
    else problems.add(`${where}.settings.${key}`, `is not a setting of ${kind.id} (expected ${Object.keys(kind.paramsSchema).join(', ') || 'none'})`)
  }
  return out
}

// Why a function: the generic rows and the problem's rows are checked the same way (kind exists, parameters valid, the kind's own
// cross-field rules), so one function does it and the two callers only differ in where the params come from
function resolve(kindId, rawParams, ctx, where, problems) {
  const kind = Object.hasOwn(KINDS, kindId) ? KINDS[kindId] : null
  if (kind === null) {
    problems.add(`${where}.kind`, `"${kindId}" is not a test kind of the judge (expected ${Object.keys(KINDS).join(', ')})`)
    return null
  }
  const { value, problems: found } = checkParams(kind.paramsSchema, rawParams, ctx, `${where}.params`)
  for (const f of found) problems.add(f.where, f.message)
  if (found.length > 0) return null
  const extra = kind.validate ? kind.validate(value) : []
  for (const f of extra) problems.add(`${where}.${f.where}`, f.message)
  return extra.length === 0 ? { kind, params: value } : null
}

// Why the entries are built here: each carries everything the runner needs (its kind, its checked params, its visibility and
// stage) so running a test never re-reads a row or re-validates.
function buildTestPlan({ spec, generic, visibleRows = [], hiddenRows = [], mode }) {
  const problems = problemList('invalid_tests')
  const ctx = { endpointKeys: spec.endpoints.map((e) => e.key) }
  const entries = []
  const seen = new Set()
  const claim = (id, where) => {
    if (seen.has(id)) problems.add(`${where}.id`, `"${id}" is used twice (test ids are never reused)`)
    seen.add(id)
  }

  // 1. the shape rules: every generic rule that fails a design (the warning rule is not a test)
  for (const rule of GENERIC_RULES.filter((r) => r.severity === 'error')) {
    claim(rule.id, `shape.${rule.id}`)
    entries.push({ id: rule.id, title: rule.title, layer: 'generic', shown: 'visible', stage: 'shape', kindId: 'shape', rule, params: {}, why: rule.why, catches: [], skipped: null })
  }

  // 2. generic.yaml, with this problem's settings and skips
  const overrides = new Map(spec.hld.generic.map((g) => [g.id, g]))
  const rows = isObject(generic) && Array.isArray(generic.tests) ? generic.tests : []
  if (rows.length === 0) problems.add('tests/generic.yaml', 'expected a non-empty list under `tests`')
  const genericIds = new Set(rows.map((r) => r?.id))
  for (const id of overrides.keys()) if (!genericIds.has(id)) problems.add(`hld.yaml generic.${id}`, 'is not a generic test of the judge (H-G01 to H-G05 and H-G18 are shape rules and cannot be changed)')
  for (const [i, row] of rows.entries()) {
    const where = `tests/generic.yaml tests[${i}]`
    if (!isObject(row) || !ID_GENERIC.test(row.id ?? '') || typeof row.title !== 'string' || typeof row.why !== 'string' || row.why === '') {
      problems.add(where, 'expected id (H-Gnn), title and why')
      continue
    }
    claim(row.id, where)
    if (!SHOWN.includes(row.shown)) problems.add(`${where}.shown`, 'expected visible or hidden')
    if (!Object.hasOwn(STAGE_INDEX, row.stage)) problems.add(`${where}.stage`, `expected one of ${Object.keys(STAGE_INDEX).join(', ')}`)
    const o = overrides.get(row.id)
    const base = { id: row.id, title: row.title, layer: 'generic', shown: row.shown, stage: row.stage, why: row.why, catches: [] }
    if (o?.skip) {
      // a skipped test is still resolved, so a typo in generic.yaml itself is found even where a problem skips the test
      resolve(row.kind, row.params ?? {}, ctx, where, problems)
      entries.push({ ...base, kindId: row.kind, kind: Object.hasOwn(KINDS, row.kind) ? KINDS[row.kind] : null, params: {}, skipped: `Skipped for this problem: ${o.why}` })
      continue
    }
    // Why the problem's own settings are named in the error: the author of hld.yaml must see which of THEIR lines is wrong
    const merged = o && Object.keys(o.settings).length > 0 && Object.hasOwn(KINDS, row.kind) ? applySettings(KINDS[row.kind], row.params ?? {}, o.settings, `hld.yaml generic.${row.id}`, problems) : (row.params ?? {})
    const r = resolve(row.kind, merged, ctx, where, problems)
    if (r) entries.push({ ...base, kindId: row.kind, kind: r.kind, params: r.params, skipped: null })
  }

  // 3. the problem's own rows, visible first, then hidden (hidden rows are given only on a Submit)
  for (const [file, list, shown] of [['tests.visible.yaml', visibleRows, 'visible'], ['tests.hidden.yaml', hiddenRows, 'hidden']]) {
    for (const [i, row] of list.entries()) {
      const where = `${file}[${i}]`
      if (!isObject(row) || !ID_SPECIFIC.test(row.id ?? '') || typeof row.title !== 'string' || typeof row.why !== 'string' || row.why === '' || typeof row.kind !== 'string') {
        problems.add(where, 'expected id (H-S-<slug>-nn), title, why and kind')
        continue
      }
      claim(row.id, where)
      // a retired row stays in the file as a tombstone (ids are never reused) and is never run
      if (row.retired !== undefined) continue
      if (!Array.isArray(row.catches) || row.catches.length === 0) problems.add(`${where}.catches`, 'needs at least one wrong design that fails this test')
      if (row.on_fail !== undefined && !ON_FAIL.includes(row.on_fail)) problems.add(`${where}.on_fail`, `expected one of ${ON_FAIL.join(', ')}`)
      // Why flattened: the row spreads one test over `load`, `fault`, `rule` and `expect` for the author's sake (22 section 6.2); a
      // kind has one flat list of settings, so the row's groups are merged into it
      const { name: ruleName, ...ruleRest } = isObject(row.rule) ? row.rule : {}
      if (ruleName !== undefined && ruleName !== row.kind) problems.add(`${where}.rule.name`, `"${ruleName}" does not match kind "${row.kind}"`)
      const raw = { ...(isObject(row.load) ? row.load : {}), ...ruleRest, ...(isObject(row.fault) ? { fault: row.fault } : {}), ...(isObject(row.expect) ? row.expect : {}) }
      const r = resolve(row.kind, raw, ctx, where, problems)
      if (!r) continue
      const stage = row.on_fail ? STAGE_OF_VERDICT[row.on_fail] : (r.kind.defaultStage ?? STAGE_OF_VERDICT[r.kind.defaultOnFail])
      entries.push({ id: row.id, title: row.title, layer: 'specific', shown, stage, kindId: row.kind, kind: r.kind, params: r.params, why: row.why, catches: row.catches ?? [], skipped: null })
    }
  }
  problems.throwIfAny()

  // Run shows the visible tests only (22 section 1); Submit shows all. Stable sort: within a stage, definition order is kept.
  const wanted = mode === 'run' ? entries.filter((e) => e.shown === 'visible') : entries
  return wanted.map((e, i) => ({ e, i })).sort((a, b) => STAGE_INDEX[a.e.stage] - STAGE_INDEX[b.e.stage] || a.i - b.i).map((x) => x.e)
}

module.exports = { buildTestPlan }
