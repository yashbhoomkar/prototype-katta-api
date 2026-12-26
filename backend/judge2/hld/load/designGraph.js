'use strict'
// Why this file exists: the reader's drawing is the one untrusted input of the HLD judge, so it is read here once, checked
// with messages that name the exact part or arrow, and turned into a frozen DesignGraph that every later step (shape rules,
// route, costs, engine) trusts. It reads the judged content only: parts with kind, zone, sizes and Serves list, and arrows
// (the format of schema/design.schema.json). Positions and labels are not judged and are not read (21 section 8).
// Turning the live canvas document (nodes, groups, edges) into this format is the job of the screens (phase H8): the canvas
// has no Serves list or zone per part yet.
const { problemList } = require('./errors')
const { deepFreeze } = require('./freeze')
const { capacityKindOf, unitsFor, capacityOf } = require('./capacity')

// Why 'client': the description's callers are drawn as parts of this kind; they are not part of the judged system
const CLIENT_KIND = 'client'
// Why a small table here: these canvas kinds take part in routing and costs but have no capacity row (nothing to scale), so the
// capacity file cannot describe them. An external service is something the servers call and the reader cannot size.
const EXTRA_KINDS = Object.freeze({
  'external-service': Object.freeze({ role: 'external', route: 'callee' }),
})
// Why this id shape: it is the canvas's own id shape (models/Canvas.js) so a real drawing never fails here on an id
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/
// Why the dotted form: a vendor component is "aws.rds"; the canvas resolves it to a generic block (components.json `block`)
const KIND_RE = /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)?$/
const ZONE_RE = /^[a-z][a-z0-9_-]*$/
const ENDPOINT_KEY_RE = /^(GET|POST|PUT|PATCH|DELETE) \/[A-Za-z0-9_./{}-]*$/
// Why a constant: the share of a cache node's memory that holds keys (used where the part is built)
const USABLE_CACHE_MEMORY = 0.75

// Why a fixed order and bounds: sizes come out in one order whatever the author wrote, so equal drawings are equal objects;
// the bounds only stop absurd values (a caps check, H-G05, judges the sensible ones and needs to SEE a too-big number)
const SIZE_FIELDS = Object.freeze([
  ['copies', 1],
  ['replicas', 0],
  ['nodes', 1],
  ['shards', 1],
])
const SIZE_MAX = 1000000
const PART_KEYS = new Set(['id', 'kind', 'name', 'zone', 'sizes', 'caller', 'serves'])
const ARROW_KEYS = new Set(['from', 'to'])
// Why: which sizes a kind actually reads (see capacity.yaml `units_from`); a size outside it has no effect, and a reader who set
// it should be told rather than believe it did something
const SIZES_READ = Object.freeze({
  one: [],
  copies: ['copies'],
  nodes: ['nodes'],
  shards: ['shards'],
  shards_with_replicas: ['replicas', 'shards'],
  search_units: ['replicas', 'shards'],
})

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

// Why: `blocks` maps a vendor component id to its generic block; it comes from components.json and is passed in so this
// module never touches a file. A vendor id without an entry is refused with a clear message, not guessed at.
function blocksFromComponents(componentsDoc) {
  const blocks = {}
  for (const c of componentsDoc.components ?? []) if (c.block) blocks[c.id] = c.block
  return Object.freeze(blocks)
}

// Why one function per concern: the part checks are long, and a reviewer should be able to read "sizes" without the rest.
function readSizes(raw, where, problems) {
  if (raw === undefined) return {}
  if (!isObject(raw)) {
    problems.add(where, 'expected an object like { copies: 3 }')
    return {}
  }
  const sizes = {}
  const known = new Set(SIZE_FIELDS.map(([k]) => k))
  for (const key of Object.keys(raw)) if (!known.has(key)) problems.add(`${where}.${key}`, `is not a size (expected ${[...known].join(', ')})`)
  for (const [key, min] of SIZE_FIELDS) {
    if (raw[key] === undefined) continue
    const v = raw[key]
    if (!Number.isInteger(v) || v < min || v > SIZE_MAX) problems.add(`${where}.${key}`, `expected a whole number from ${min} to ${SIZE_MAX}, got ${JSON.stringify(v)}`)
    else sizes[key] = v
  }
  return sizes
}

// Why: turns the drawing into the DesignGraph. `capacity` (from buildCapacity) says what each kind is and how many units a part
// has. options.blocks resolves vendor ids; options.endpointKeys (the problem's endpoints) lets a stale Serves entry be reported.
function buildDesignGraph(doc, capacity, options = {}) {
  const problems = problemList('invalid_design')
  const warnings = []
  const blocks = options.blocks ?? {}
  const endpointKeys = options.endpointKeys ? new Set(options.endpointKeys) : null

  if (!isObject(doc)) problems.add('(drawing)', 'expected an object with parts and arrows')
  problems.throwIfAny()
  if (!Array.isArray(doc.parts) || doc.parts.length === 0) problems.add('parts', 'expected a non-empty list')
  if (!Array.isArray(doc.arrows)) problems.add('arrows', 'expected a list (it may be empty)')
  problems.throwIfAny()

  const parts = []
  const seen = new Set()
  for (const [i, p] of doc.parts.entries()) {
    const where = `parts[${i}]`
    if (!isObject(p)) {
      problems.add(where, 'expected an object')
      continue
    }
    for (const key of Object.keys(p)) if (!PART_KEYS.has(key)) problems.add(`${where}.${key}`, `is not a known field (expected ${[...PART_KEYS].join(', ')})`)
    if (typeof p.id !== 'string' || !ID_RE.test(p.id)) {
      problems.add(`${where}.id`, 'expected letters, digits, _ or -, 1 to 32 characters, starting with a letter or digit')
      continue
    }
    if (seen.has(p.id)) problems.add(`${where}.id`, `"${p.id}" is used by two parts`)
    seen.add(p.id)
    const at = `${where} (${p.id})`

    if (typeof p.kind !== 'string' || !KIND_RE.test(p.kind)) {
      problems.add(`${at}.kind`, 'expected a component id such as server or aws.rds')
      continue
    }
    const isClient = p.kind === CLIENT_KIND
    const generic = Object.hasOwn(blocks, p.kind) ? blocks[p.kind] : p.kind
    let capKind = null
    let role = null
    let route = 'callee'
    if (isClient) route = 'source'
    else if (Object.hasOwn(EXTRA_KINDS, generic)) ({ role, route } = EXTRA_KINDS[generic])
    else {
      capKind = capacityKindOf(capacity, generic)
      if (capKind !== null) ({ role, route } = capacity.kinds[capKind])
      else if (p.kind.includes('.') && !Object.hasOwn(blocks, p.kind)) {
        problems.add(`${at}.kind`, `"${p.kind}" is not a component the judge knows`)
        continue
      } else warnings.push({ code: 'no_capacity', part: p.id, message: `${p.kind} has no capacity numbers yet, so the judge treats it as carrying no load` })
    }

    if (p.name !== undefined && (typeof p.name !== 'string' || p.name === '')) problems.add(`${at}.name`, 'expected text')
    if (p.zone !== undefined && p.zone !== null && (typeof p.zone !== 'string' || !ZONE_RE.test(p.zone))) problems.add(`${at}.zone`, 'expected a zone name such as zone-a, or null')
    const sizes = readSizes(p.sizes, `${at}.sizes`, problems)

    let caller = null
    if (isClient) {
      if (typeof p.caller !== 'string' || p.caller === '') problems.add(`${at}.caller`, 'a client must name the problem caller it stands for')
      else caller = p.caller
    } else if (p.caller !== undefined) problems.add(`${at}.caller`, 'only a client has a caller')

    let serves = []
    if (p.serves !== undefined) {
      if (route !== 'code') problems.add(`${at}.serves`, `only a server or function has a Serves list, not ${p.kind}`)
      else if (!Array.isArray(p.serves) || p.serves.some((s) => typeof s !== 'string' || !ENDPOINT_KEY_RE.test(s))) {
        problems.add(`${at}.serves`, 'expected a list of endpoints like "GET /links/{code}"')
      } else {
        if (new Set(p.serves).size !== p.serves.length) problems.add(`${at}.serves`, 'lists an endpoint twice')
        serves = [...p.serves]
        if (endpointKeys) for (const s of serves) if (!endpointKeys.has(s)) warnings.push({ code: 'unknown_endpoint', part: p.id, message: `serves "${s}", which the problem does not have` })
      }
    }

    // sizes outside what the kind reads do nothing; saying so beats a silent no-op
    const read = capKind === null ? null : SIZES_READ[capacity.kinds[capKind].unitsFrom]
    for (const key of Object.keys(sizes)) {
      if (isClient || (read !== null && !read.includes(key))) warnings.push({ code: 'size_unused', part: p.id, message: `${key} has no effect on ${isClient ? 'a client' : p.kind}` })
    }

    // Why 0.75: a cache node keeps part of its memory for its own overhead and replication buffers (capacity.yaml), and managed
    // Redis reserves a quarter by default. Claude's choice, owner to confirm.
    // Why only with an entry: a part keeps the id of its cloud service when that service has limits of its own, so every later
    // reader asks for those; all other parts are exactly as before
    const service = capKind !== null && capacity.services?.[p.kind]?.kind === capKind ? p.kind : undefined
    // Why only with no drawn replica: a drawn one is judged as before (promoted, or lost); the service's own standby is what
    // keeps a part with none from dying for good
    const standby = service !== undefined && (sizes.replicas ?? 0) === 0 ? capacity.services[service].standby : undefined
    const memory = role === 'cache' && capKind !== null ? capacityOf(capacity, capKind, 'memory_gb', sizes, { service }) : null

    parts.push({
      // Why only on a cache: the one kind whose memory decides an answer (how much of the hot set it holds)
      ...(memory && { memoryGb: memory.total * USABLE_CACHE_MEMORY }),
      id: p.id,
      kind: p.kind,
      capKind,
      ...(service && { service }),
      // Why on the part: the engine and the unit test read it from the drawing, with no second look-up of the service
      ...(standby && { standby }),
      role,
      route,
      name: p.name ?? p.id,
      zone: isClient ? null : (p.zone ?? null),
      // outside: not part of the judged system (a caller); regional: a managed service spread over every zone (zone null,
      // 21 section 13 row 24); zone: sits in one zone only
      placement: isClient ? 'outside' : p.zone == null ? 'regional' : 'zone',
      sizes,
      units: capKind === null ? 1 : unitsFor(capacity, capKind, sizes),
      caller,
      serves,
    })
  }

  // arrows are checked after all parts are known, so an arrow may name a part listed later
  const ids = new Set(parts.map((p) => p.id))
  const arrows = []
  const arrowSeen = new Set()
  for (const [i, a] of doc.arrows.entries()) {
    const where = `arrows[${i}]`
    if (!isObject(a)) {
      problems.add(where, 'expected { from, to }')
      continue
    }
    for (const key of Object.keys(a)) if (!ARROW_KEYS.has(key)) problems.add(`${where}.${key}`, 'is not a known field (expected from, to)')
    let ok = true
    for (const end of ['from', 'to']) {
      if (!ids.has(a[end])) {
        problems.add(`${where}.${end}`, `"${a[end]}" is not a part of the drawing`)
        ok = false
      }
    }
    if (!ok) continue
    if (a.from === a.to) {
      problems.add(where, `"${a.from}" has an arrow to itself`)
      continue
    }
    // the same arrow drawn twice carries no more traffic, so it is kept once
    const key = `${a.from}>${a.to}`
    if (arrowSeen.has(key)) {
      warnings.push({ code: 'arrow_repeated', message: `the arrow ${a.from} to ${a.to} is drawn twice; it counts once` })
      continue
    }
    arrowSeen.add(key)
    arrows.push({ from: a.from, to: a.to })
  }

  problems.throwIfAny()
  return deepFreeze({ parts, arrows, warnings })
}

module.exports = { buildDesignGraph, blocksFromComponents, CLIENT_KIND }
