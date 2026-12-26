'use strict'
// Why this file exists: capacity.yaml says what ONE unit of each kind can do; the engine needs "what can THIS part do". This
// module turns the parsed file into a frozen lookup and answers that question, applying `scope`, `shared_pool`, `pool_budget`
// and `scales_with` in one place (api #125, the seven points settled in H3), so the engine and the shape rules never
// re-derive them. It takes the parsed document, not a file: the browser bundles capacity.yaml and Node reads it, and neither
// path is this module's business.
const { problemList } = require('./errors')
const { deepFreeze } = require('./freeze')

// Why closed lists: a typo in capacity.yaml ("scops: unit") must fail the load, not make a limit silently scale by the default.
const SCOPES = ['unit', 'shard', 'part', 'account', 'namespace', 'pop']
const ROUTES = ['front', 'code', 'callee']
const UNITS_FROM = ['one', 'copies', 'nodes', 'shards', 'shards_with_replicas', 'search_units']
const SCALES_WITH = ['units', 'replicas', 'partitions']
// Why the same list as hld.schema.json: a role in capacity.yaml must be a name hld.yaml's rows can use, or nothing maps to it
const ROLES = ['server', 'cache', 'db', 'queue', 'topic', 'stream', 'object_store', 'search', 'worker', 'function', 'external', 'cdn', 'realtime', 'notification', 'workflow', 'graph', 'timeseries', 'vector', 'file_store', 'coordination', 'identity', 'secrets', 'model', 'monitoring', 'warehouse', 'pipeline']
// Why only these two share across parts: `account` and `namespace` are the scopes whose value is one budget for the whole drawing
const SHARED_SCOPES = ['account', 'namespace']
// Why `rate`: the budget a pooled limit joins when it does not name one (the common case: requests/s, messages/s)
const DEFAULT_BUDGET = 'rate'

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

// Why the first word: pool members of one budget must be measured alike ("requests/s" with "requests/s", never with "requests"
// of a burst bucket); the unit text always starts with its measure, so the first word is a cheap, readable test.
const measureOf = (unitText) => String(unitText).split(/[\s(]/)[0]

// Why one reader for both files: a service's limit must pass the same checks as a kind's, or a typo there would silently scale a
// limit by the default. `seen` holds the names already read in this list. Returns null when the entry has no name to go by.
function readLimit(l, lw, seen, problems) {
  if (!isObject(l) || typeof l.name !== 'string') {
    problems.add(lw, 'expected an object with a name')
    return null
  }
  if (Object.hasOwn(seen, l.name)) problems.add(lw, `limit "${l.name}" is listed twice`)
  if (typeof l.value !== 'number' || !Number.isFinite(l.value) || l.value <= 0) problems.add(`${lw}.value`, 'expected a positive number')
  if (typeof l.unit !== 'string') problems.add(`${lw}.unit`, 'is required text')
  if (!SCOPES.includes(l.scope)) problems.add(`${lw}.scope`, `expected one of ${SCOPES.join(', ')}`)
  if (l.scales_with !== undefined) {
    if (!SCALES_WITH.includes(l.scales_with)) problems.add(`${lw}.scales_with`, `expected one of ${SCALES_WITH.join(', ')}`)
    // a fixed ceiling does not grow with anything, so naming a size there is a mistake worth stopping on
    if (l.scope !== 'unit') problems.add(`${lw}.scales_with`, 'only a limit with scope unit can scale with a size')
  }
  if (l.shared_pool !== undefined) {
    if (typeof l.shared_pool !== 'string') problems.add(`${lw}.shared_pool`, 'expected a pool id')
    // a pool is one budget for the whole drawing; a per-unit or per-part limit has no such budget to share
    else if (!SHARED_SCOPES.includes(l.scope)) problems.add(`${lw}.shared_pool`, 'only an account or namespace limit can join a pool')
  } else if (l.pool_budget !== undefined) problems.add(`${lw}.pool_budget`, 'needs a shared_pool')
  // Why a flag and not a number: some managed stores add capacity by themselves, so the value is one slice of many
  if (l.grows_with_load !== undefined && (l.grows_with_load !== true || l.scope !== 'unit')) problems.add(`${lw}.grows_with_load`, 'expected true, on a limit with scope unit')
  // Why: a limit may hold higher for a short time (a node's network credits). A burst that is not above the value, or has no
  // length, would silently change nothing or never end
  const b = l.burst
  if (b !== undefined && !(isObject(b) && typeof b.value === 'number' && Number.isFinite(b.value) && b.value > l.value && typeof b.for_at_most_s === 'number' && b.for_at_most_s > 0)) {
    problems.add(`${lw}.burst`, 'expected { value: a number above the limit value, for_at_most_s: a positive number }')
  }
  const sharedPool = typeof l.shared_pool === 'string' && SHARED_SCOPES.includes(l.scope) ? l.shared_pool : null
  return {
    ...(isObject(b) && { burst: { value: b.value, forAtMostS: b.for_at_most_s } }),
    grows: l.grows_with_load === true,
    name: l.name,
    value: l.value,
    unit: l.unit,
    scope: l.scope,
    scalesWith: l.scales_with ?? null,
    sharedPool,
    poolBudget: sharedPool === null ? null : (l.pool_budget ?? DEFAULT_BUDGET),
    estimate: l.estimate === true,
  }
}

// Why: collects who draws from a pool; `owner` names the kind (and service) for the error message and the member list
function joinPool(poolMembers, limit, owner) {
  const pool = (poolMembers[limit.sharedPool] ??= {})
  ;(pool[limit.poolBudget] ??= []).push({ ...owner, limit: limit.name, value: limit.value, measure: measureOf(limit.unit) })
}

// Why the lowest value: a shared budget can be no larger than what its smallest member documents
function settlePools(poolMembers, problems) {
  const pools = {}
  for (const [poolId, budgets] of Object.entries(poolMembers)) {
    pools[poolId] = {}
    for (const [budget, members] of Object.entries(budgets)) {
      if (new Set(members.map((m) => m.measure)).size > 1) {
        problems.add(`pools.${poolId}.${budget}`, `members are measured differently (${[...new Set(members.map((m) => m.measure))].join(', ')}); name a pool_budget for each`)
      }
      pools[poolId][budget] = {
        value: Math.min(...members.map((m) => m.value)),
        members: members.map(({ value, measure, ...m }) => m),
      }
    }
  }
  return pools
}

// Why this builder: validate once at load (22 section 8: parameters are checked when the problem loads, not mid-run), then
// hand out a frozen object. Every problem is collected, so the author of capacity.yaml sees them all in one run.
function buildCapacity(doc) {
  const problems = problemList('invalid_capacity')
  if (!isObject(doc) || !isObject(doc.kinds)) {
    problems.add('(file)', 'expected an object with a `kinds` map')
    problems.throwIfAny()
  }
  if (doc.version !== 1) problems.add('version', `expected 1, got ${JSON.stringify(doc.version)}`)

  const kinds = {}
  const byCanvasKind = {}
  // pool id -> budget name -> members; filled while reading limits, resolved to a value after all kinds are read
  const poolMembers = {}

  for (const [kindId, raw] of Object.entries(doc.kinds)) {
    const where = `kinds.${kindId}`
    if (!isObject(raw)) {
      problems.add(where, 'expected an object')
      continue
    }
    if (typeof raw.unit !== 'string' || raw.unit === '') problems.add(`${where}.unit`, 'is required text')
    if (typeof raw.canvas_kind !== 'string' || raw.canvas_kind === '') problems.add(`${where}.canvas_kind`, 'is required text')
    else if (Object.hasOwn(byCanvasKind, raw.canvas_kind)) {
      problems.add(`${where}.canvas_kind`, `"${raw.canvas_kind}" is already used by ${byCanvasKind[raw.canvas_kind]}`)
    } else byCanvasKind[raw.canvas_kind] = kindId
    if (raw.role !== null && !ROLES.includes(raw.role)) problems.add(`${where}.role`, `expected null or one of ${ROLES.join(', ')}`)
    if (!ROUTES.includes(raw.route)) problems.add(`${where}.route`, `expected one of ${ROUTES.join(', ')}`)
    if (!UNITS_FROM.includes(raw.units_from)) problems.add(`${where}.units_from`, `expected one of ${UNITS_FROM.join(', ')}`)
    // Why checked: the outage of an election is read from it, and a missing number would make the timeline wait for ever
    if (raw.quorum !== undefined && !(isObject(raw.quorum) && raw.quorum.failover_s > 0)) problems.add(`${where}.quorum`, 'expected { failover_s: a positive number }')
    if (!Array.isArray(raw.limits) || raw.limits.length === 0) {
      problems.add(`${where}.limits`, 'expected a non-empty list')
      continue
    }

    const limits = {}
    for (const [i, l] of raw.limits.entries()) {
      const limit = readLimit(l, `${where}.limits[${i}]`, limits, problems)
      if (limit === null) continue
      limits[limit.name] = limit
      if (limit.sharedPool !== null) joinPool(poolMembers, limit, { kind: kindId })
    }
    kinds[kindId] = {
      id: kindId,
      canvasKind: raw.canvas_kind,
      role: raw.role ?? null,
      route: raw.route,
      unitsFrom: raw.units_from,
      // Why copied only when written: a quorum kind serves only while a majority of its units lives (engine/steady.js, timeline.js)
      ...(raw.quorum === undefined ? {} : { quorum: raw.quorum }),
      unit: raw.unit,
      limits,
    }
  }

  // Why after the kinds: a pool's value is the lowest among members that may sit in different kinds, so it can only be
  // settled once every kind has been read.
  const pools = settlePools(poolMembers, problems)

  problems.throwIfAny()
  return deepFreeze({ version: doc.version, kinds, byCanvasKind, pools })
}

// Why a separate lookup by canvas kind: the drawing says "sql-database" and the file says sql_database; the loader asks once
// and keeps the capacity id, so no later step guesses at spellings. null means "the judge has no numbers for this kind".
function capacityKindOf(capacity, canvasKind) {
  return Object.hasOwn(capacity.byCanvasKind, canvasKind) ? capacity.byCanvasKind[canvasKind] : null
}

// Why a helper: every reader of a part's limit needs the same three fields of the part, and leaving one out (the service) would
// silently judge a named service by the kind's number
function partCapacity(capacity, part, limitName, options) {
  return capacityOf(capacity, part.capKind, limitName, part.sizes, { ...options, service: part.service })
}

// Why one function for "how many units": the same part has a different count for different limits (a search unit's queries/s
// follow replicas, its storage follows partitions), and every caller must get the same answer. `scalesWith` null means the
// kind's own `units_from`. A size the reader left out counts as the schema's default: 1 copy/node/shard, 0 replicas.
function unitsFor(capacity, kindId, sizes, scalesWith = null) {
  const kind = capacity.kinds[kindId]
  const copies = sizes.copies ?? 1
  const nodes = sizes.nodes ?? 1
  const shards = sizes.shards ?? 1
  const replicas = sizes.replicas ?? 0
  // replicas are EXTRA copies besides the first (a primary and its read replicas), so each adds one unit
  if (scalesWith === 'replicas') return 1 + replicas
  // a partition is what `shards` counts
  if (scalesWith === 'partitions') return shards
  switch (kind.unitsFrom) {
    case 'copies':
      return copies
    case 'nodes':
      return nodes
    case 'shards':
      return shards
    // every shard is a primary with its own replicas, so the nodes multiply
    case 'shards_with_replicas':
      return shards * (1 + replicas)
    // an Azure search unit is one replica x one partition
    case 'search_units':
      return (1 + replicas) * shards
    default:
      return 1
  }
}

// Why a function: the engines treat a part split into shards as that many small databases, and only a kind with primaries and
// replicas is split that way (a key-value table's partitions are its units and already behave so).
function shardsOf(capacity, kindId, sizes) {
  return capacity.kinds[kindId]?.unitsFrom === 'shards_with_replicas' ? (sizes.shards ?? 1) : 1
}

// Why one lookup: a part that stands for a named cloud service reads that service's limits, a basic part its kind's. The kind is
// checked too, so a service id never changes the numbers of a part of another kind.
function limitsOf(capacity, kindId, service) {
  const own = service === undefined ? undefined : capacity.services?.[service]
  return own?.kind === kindId ? own.limits : capacity.kinds[kindId].limits
}

// Why this is the one place that applies `scope`: demand is compared with what the part can do, and "can do" differs by scope.
//   unit       -> value x units (units from scales_with or the kind)
//   shard      -> value x shards: a ceiling of one primary, and every shard has its own (1 shard: the same as `part`)
//   part, pop  -> value, a fixed ceiling that adding units does not raise
//   account, namespace -> value (or the lowest of its pool budget), one budget shared by every part with the same `shareKey`;
//                         the engine adds up the demand of all parts with that key before comparing
// Returns null for a limit the file does not have, so a caller can tell "no number" from "zero".
// `lastsS`: how long the load lasts, for a load known to end. Left out, the load is steady and only the sustained value counts.
function capacityOf(capacity, kindId, limitName, sizes, { lastsS, service } = {}) {
  if (!Object.hasOwn(capacity.kinds, kindId)) return null
  const limits = limitsOf(capacity, kindId, service)
  if (!Object.hasOwn(limits, limitName)) return null
  let l = limits[limitName]
  // Why the unit text changes too: a reader must not be told a burst figure is the sustained one
  if (l.burst && lastsS !== undefined && lastsS <= l.burst.forAtMostS) l = { ...l, value: l.burst.value, unit: l.unit.replace('sustained', 'burst') }
  const base = { kind: kindId, limit: l.name, unit: l.unit, scope: l.scope, estimate: l.estimate, perUnit: l.value, ...(l.grows && { grows: true }), ...(l.unlimited && { unlimited: true }) }
  if (l.scope === 'unit') {
    const units = unitsFor(capacity, kindId, sizes, l.scalesWith)
    // Why `everyShard`: a limit that only copies raise is spent on every shard by every call (a search looks in all of them),
    // so both engines must not divide its demand by the shards
    return { ...base, units, total: l.value * units, shareKey: null, ...(l.scalesWith === 'replicas' && { everyShard: true }) }
  }
  if (l.scope === 'shard') return { ...base, units: null, total: l.value * shardsOf(capacity, kindId, sizes), shareKey: null }
  if (l.scope === 'part' || l.scope === 'pop') return { ...base, units: null, total: l.value, shareKey: null }
  // account or namespace: one budget for the whole drawing (a drawing is one account, one Region, one namespace)
  if (l.sharedPool !== null) {
    const budget = capacity.pools[l.sharedPool][l.poolBudget]
    return { ...base, units: null, total: budget.value, shareKey: `pool:${l.sharedPool}:${l.poolBudget}` }
  }
  // Why the service in the key: a service's own quota is not the budget of another vendor's service of the same kind
  return { ...base, units: null, total: l.value, shareKey: `${l.scope}:${l.service ?? kindId}.${l.name}` }
}

module.exports = { buildCapacity, capacityKindOf, unitsFor, shardsOf, capacityOf, partCapacity, limitsOf, readLimit, joinPool, settlePools, measureOf, ROLES }
