'use strict'
// Why this file exists: capacity.yaml has one number per kind, the weakest cloud's, so a drawing with a named service was failed
// (or passed) on another vendor's limit. services.yaml holds, per component id, only the limits that differ; this module checks it
// against the capacity table once and adds it to that table. Basic parts have no entry, so their numbers cannot change.
const { problemList } = require('./errors')
const { deepFreeze } = require('./freeze')
const { capacityKindOf, readLimit, joinPool, settlePools, measureOf } = require('./capacity')

// Why a huge number and not Infinity: "no documented limit" must never fill up, and Infinity would turn into NaN in the
// timeline's sums and into null in a result sent as JSON
const UNLIMITED = 1e12
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const isText = (v) => typeof v === 'string' && v !== ''

// Why required: a number with no public page cannot be checked by a reader of a verdict (same rule as capacity.yaml)
function checkSources(l, where, problems) {
  const good = (s) => isObject(s) && /^https:\/\//.test(s.url) && DATE_RE.test(s.read_on) && isText(s.says)
  if (!Array.isArray(l.sources) || l.sources.length === 0 || !l.sources.every(good)) problems.add(`${where}.sources`, 'expected a non-empty list of { url (https), read_on (YYYY-MM-DD), says }')
  if (typeof l.estimate !== 'boolean') problems.add(`${where}.estimate`, 'expected true or false')
  else if (l.estimate && !isText(l.basis)) problems.add(`${where}.basis`, 'is required on an estimate')
}

// Why its own step: an unlimited row has no number to check, so it borrows the kind's unit and scope and drops what only a number has
function asRow(l, base) {
  if (l.unlimited === undefined) return l
  return { name: l.name, value: UNLIMITED, unit: l.unit ?? base.unit, scope: l.scope ?? base.scope, estimate: l.estimate }
}

// Why checked like a limit: it decides whether a lost store comes back, so it needs a time, a public page and an honest `estimate`.
// `spans_zones` is separate from the standby itself: some providers keep the copy in the same zone unless the buyer chooses otherwise.
function readStandby(s, where, problems) {
  if (!isObject(s)) {
    problems.add(where, 'expected { failover_s, spans_zones, estimate, basis, sources }')
    return null
  }
  if (typeof s.failover_s !== 'number' || !Number.isFinite(s.failover_s) || s.failover_s <= 0) problems.add(`${where}.failover_s`, 'expected a positive number')
  if (typeof s.spans_zones !== 'boolean') problems.add(`${where}.spans_zones`, 'expected true or false')
  checkSources(s, where, problems)
  return { failoverS: s.failover_s, spansZones: s.spans_zones === true }
}

// Why `blocks` (component id -> generic block, from components.json): a mistyped id would otherwise be a row nobody ever reads.
// Returns the capacity table with `services`: id -> { kind, limits, standby? }, the kind's limits with the service's own laid over
// them, and the standby copy the service keeps whatever is drawn.
function withServices(capacity, doc, blocks) {
  const problems = problemList('invalid_services')
  if (!isObject(doc) || !isObject(doc.services)) {
    problems.add('(file)', 'expected an object with a `services` map')
    problems.throwIfAny()
  }
  if (doc.version !== 1) problems.add('version', `expected 1, got ${JSON.stringify(doc.version)}`)
  const services = {}
  const poolMembers = {}
  for (const [id, raw] of Object.entries(doc.services)) {
    const where = `services.${id}`
    const kindId = Object.hasOwn(blocks, id) ? capacityKindOf(capacity, blocks[id]) : null
    if (kindId === null) {
      problems.add(where, 'is not a component with capacity numbers')
      continue
    }
    // Why `limits` may be left out beside a standby: DynamoDB's numbers are the kind's own, only its copies are a fact of the service
    const given = isObject(raw) && raw.limits === undefined && raw.built_in_standby !== undefined ? [] : raw?.limits
    if (!Array.isArray(given) || (given.length === 0 && raw.built_in_standby === undefined)) {
      problems.add(`${where}.limits`, 'expected a non-empty list')
      continue
    }
    const standby = raw.built_in_standby === undefined ? null : readStandby(raw.built_in_standby, `${where}.built_in_standby`, problems)
    const kindLimits = capacity.kinds[kindId].limits
    const own = {}
    for (const [i, l] of given.entries()) {
      const lw = `${where}.limits[${i}]`
      const base = isObject(l) && Object.hasOwn(kindLimits, l.name) ? kindLimits[l.name] : null
      if (base === null) {
        problems.add(`${lw}.name`, `"${l?.name}" is not a limit of ${kindId}`)
        continue
      }
      if (l.unlimited !== undefined && (l.unlimited !== true || l.value !== undefined)) problems.add(`${lw}.unlimited`, 'expected true, and no value beside it')
      checkSources(l, lw, problems)
      const limit = readLimit(asRow(l, base), lw, own, problems)
      // Why the first word: the engine compares the same demand with either number, so both must count the same thing
      if (typeof limit.unit === 'string' && measureOf(limit.unit) !== measureOf(base.unit)) problems.add(`${lw}.unit`, `is measured differently from the kind's "${base.unit}"`)
      own[limit.name] = { ...limit, service: id, ...(l.unlimited === true && { unlimited: true }) }
      if (limit.sharedPool === null) continue
      // Why refused: joining a kind's pool would change the budget of basic parts too
      if (Object.hasOwn(capacity.pools, limit.sharedPool)) problems.add(`${lw}.shared_pool`, `"${limit.sharedPool}" is a pool of capacity.yaml`)
      else joinPool(poolMembers, limit, { kind: kindId, service: id })
    }
    services[id] = { kind: kindId, limits: { ...kindLimits, ...own }, ...(standby && { standby }) }
  }
  const pools = settlePools(poolMembers, problems)
  problems.throwIfAny()
  return deepFreeze({ ...capacity, pools: { ...capacity.pools, ...pools }, services })
}

module.exports = { withServices, UNLIMITED }
