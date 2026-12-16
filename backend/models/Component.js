// model: the components file format (API-DESIGN 3.3.2) and a plain validator (no database, no Mongoose)
const { isText, isObject } = require('./rules')

// block ids and the name part of a service id: lowercase and URL-safe, so they are safe inside a canvas and in search
const NAME_REGEX = /^[a-z0-9-]+$/
// titles and summaries are shown in a narrow sidebar, so they are kept short
const TITLE_MAX = 60
const SUMMARY_MAX = 160
// aliases are search words; more than this is keyword stuffing and bloats the list every visitor downloads
const ALIASES_MAX = 12

const TOP_KEYS = ['categories', 'providers', 'components']
const COMPONENT_KEYS = ['id', 'title', 'category', 'provider', 'block', 'aliases', 'summary', 'docs', 'retired', 'role', 'props', 'model']

// the nine ways traffic can move through a block (API-DESIGN 3.3.3); the simulator has one routing rule per role,
// so a block with any other role would be silently skipped by it, and the file must fail at startup instead
const ROLES = ['source', 'proxy', 'edge-cache', 'compute', 'cache', 'store', 'queue', 'fanout', 'sink']
const PROP_KINDS = ['int', 'number', 'bool']
const PROP_KEYS = ['key', 'title', 'kind', 'min', 'max', 'default', 'unit']
const MODEL_KEYS = ['capacity', 'latencyMs', 'units', 'readReplicas', 'readFromReplicas']
// camelCase because a key is a property name in a saved canvas (props.hitRatio) and in the settings panel
const PROP_KEY_REGEX = /^[a-z][A-Za-z0-9]{0,31}$/
const PROP_TITLE_MAX = 40
const PROP_UNIT_MAX = 20

// the settings the simulator reads by name, listed so a typo in the file ("hitRatoi") fails the deploy instead of becoming NaN in a run
// roles that read a setting, and the few blocks with special behaviour in the engine (services/simulator.js), are all here in one place
const REQUIRED_PROPS_BY_ROLE = { cache: ['hitRatio'], 'edge-cache': ['hitRatio'] }
const REQUIRED_PROPS_BY_BLOCK = {
  client: ['rps', 'readRatio'],
  scheduler: ['jobsPerMinute'],
  'api-gateway': ['rateLimit'],
  server: ['instances', 'autoscale', 'maxInstances'],
  function: ['maxConcurrency'],
  'event-stream': ['partitions'],
  'external-service': ['latencyMs', 'rateLimit'],
  'data-pipeline': ['throughput'],
}

// a service's "docs" link opens from the sidebar, so it may only point at a provider's own pages: a typo or a hijacked
// link then cannot send readers to another site, and a list of prefixes is simple to extend when a provider moves its docs
const DOCS_PREFIXES = [
  'https://aws.amazon.com/',
  'https://docs.aws.amazon.com/',
  'https://cloud.google.com/',
  'https://firebase.google.com/',
  'https://learn.microsoft.com/',
  'https://azure.microsoft.com/',
]
// a generous cap so one runaway value cannot bloat the list every visitor downloads
const DOCS_MAX = 200

// true when the value is an https link on an official provider domain; a prefix must be followed by something, and
// whitespace is refused because a link with a space or newline in it is a broken or smuggled one
const isOfficialDocsUrl = (v) =>
  typeof v === 'string' && v.length <= DOCS_MAX && !/\s/.test(v) && DOCS_PREFIXES.some((p) => v.startsWith(p) && v.length > p.length)

// a category or provider is just { id, title }; one checker so they cannot drift apart
// returns the set of ids it accepted, which the component checks use
const checkLabels = (list, name, fail) => {
  const ids = new Set()
  if (!Array.isArray(list) || list.length === 0) {
    fail(`${name} must be a non-empty array`)
    return ids
  }
  list.forEach((item, i) => {
    const path = `${name}[${i}]`
    if (!isObject(item)) return fail(`${path} must be an object`)
    if (typeof item.id !== 'string' || !NAME_REGEX.test(item.id)) fail(`${path}.id must match ${NAME_REGEX.source}`)
    else if (ids.has(item.id)) fail(`${path}.id "${item.id}" is duplicated`)
    else ids.add(item.id)
    if (!isText(item.title) || item.title.length > TITLE_MAX) fail(`${path}.title must be a non-empty string of at most ${TITLE_MAX} characters`)
    for (const key of Object.keys(item)) if (key !== 'id' && key !== 'title') fail(`${path}.${key} is not a known field`)
  })
  return ids
}

const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v)

// one setting of a block (the settings panel renders from these, and the canvas validator checks saved values against them)
// returns nothing; problems go through fail. A bool has no range or unit; a number has all of min, max, default and unit,
// so the panel never has to guess a slider's bounds
const checkProp = (p, path, fail) => {
  if (!isObject(p)) return fail(`${path} must be an object`)
  for (const key of Object.keys(p)) if (!PROP_KEYS.includes(key)) fail(`${path}.${key} is not a known field`)
  if (typeof p.key !== 'string' || !PROP_KEY_REGEX.test(p.key)) fail(`${path}.key must match ${PROP_KEY_REGEX.source}`)
  if (!isText(p.title) || p.title.length > PROP_TITLE_MAX) fail(`${path}.title must be a non-empty string of at most ${PROP_TITLE_MAX} characters`)
  if (!PROP_KINDS.includes(p.kind)) return fail(`${path}.kind must be one of ${PROP_KINDS.join(', ')}`)
  if (p.kind === 'bool') {
    if (typeof p.default !== 'boolean') fail(`${path}.default must be true or false`)
    for (const key of ['min', 'max', 'unit']) if (p[key] !== undefined) fail(`${path}.${key} is not allowed on a bool setting`)
    return
  }
  // an int's bounds and default must be whole too, or the settings panel could offer a value that a save refuses
  const ok = p.kind === 'int' ? Number.isInteger : isFiniteNumber
  for (const key of ['min', 'max', 'default']) {
    if (!ok(p[key])) fail(`${path}.${key} must be ${p.kind === 'int' ? 'a whole number' : 'a finite number'}`)
  }
  if (ok(p.min) && ok(p.max) && ok(p.default) && !(p.min <= p.default && p.default <= p.max)) fail(`${path} must have min <= default <= max`)
  // null is allowed for a unit-less number; the key must still be present so a forgotten unit is noticed
  if (!(p.unit === null || (isText(p.unit) && p.unit.length <= PROP_UNIT_MAX))) fail(`${path}.unit must be null or a string of at most ${PROP_UNIT_MAX} characters`)
}

// a block's settings: unique keys, each well-formed; returns the Map of declared settings, which the model check needs
const checkProps = (props, name, fail) => {
  const byKey = new Map()
  if (!Array.isArray(props)) {
    fail(`${name}.props must be an array (empty when the block has no settings)`)
    return byKey
  }
  props.forEach((p, j) => {
    checkProp(p, `${name}.props[${j}]`, fail)
    if (!isObject(p) || typeof p.key !== 'string') return
    if (byKey.has(p.key)) fail(`${name}.props[${j}].key "${p.key}" is duplicated`)
    else byKey.set(p.key, p)
  })
  return byKey
}

// how a block behaves under load: per-unit capacity, latency, and which settings scale it; every number is a round teaching
// assumption, not a provider's limit, and all of it is declared here so the simulator has no per-block numbers of its own
const checkModel = (m, name, props, fail) => {
  const path = `${name}.model`
  if (!isObject(m)) return fail(`${path} must be an object`)
  for (const key of Object.keys(m)) if (!MODEL_KEYS.includes(key)) fail(`${path}.${key} is not a known field`)
  // null means managed: never the bottleneck, so it has no number to scale
  const c = m.capacity
  if (c !== null) {
    if (!isObject(c) || !isFiniteNumber(c.read) || !isFiniteNumber(c.write) || c.read <= 0 || c.write <= 0) fail(`${path}.capacity must be null or { read, write } of positive numbers`)
    else for (const key of Object.keys(c)) if (key !== 'read' && key !== 'write') fail(`${path}.capacity.${key} is not a known field`)
  }
  const l = m.latencyMs
  if (!isObject(l) || !isFiniteNumber(l.read) || !isFiniteNumber(l.write) || l.read < 0 || l.write < 0) fail(`${path}.latencyMs must be { read, write } of numbers of 0 or more`)
  // each of these names a setting, so a rename in props cannot silently leave the model pointing at nothing
  const names = (field, kind) => {
    if (m[field] === undefined) return
    const p = typeof m[field] === 'string' ? props.get(m[field]) : undefined
    if (!p || p.kind !== kind) fail(`${path}.${field} must name a declared ${kind} setting`)
    if (c === null && field !== 'readFromReplicas') fail(`${path}.${field} needs a capacity to scale`)
  }
  names('units', 'int')
  names('readReplicas', 'int')
  names('readFromReplicas', 'bool')
  if (m.readFromReplicas !== undefined && m.readReplicas === undefined) fail(`${path}.readFromReplicas needs readReplicas`)
}

// collects every error instead of stopping at the first, so one deploy attempt shows all problems
// file is the file name, used to say where to look
const validateComponents = (obj, file) => {
  const errors = []
  const fail = (msg) => errors.push(`${file}: ${msg}`)
  // nothing below works on a non-object, so stop here
  if (!isObject(obj)) return [`${file}: must be a JSON object`]
  for (const key of Object.keys(obj)) if (!TOP_KEYS.includes(key)) fail(`${key} is not a known field`)

  const categoryIds = checkLabels(obj.categories, 'categories', fail)
  const providerIds = checkLabels(obj.providers, 'providers', fail)
  if (!Array.isArray(obj.components) || obj.components.length === 0) {
    fail('components must be a non-empty array')
    return errors
  }

  // ids and blocks are collected first so a service may be listed before the block it names
  const seen = new Set()
  const blockIds = new Set()
  for (const c of obj.components) {
    if (isObject(c) && typeof c.id === 'string' && c.provider === null) blockIds.add(c.id)
  }

  obj.components.forEach((c, i) => {
    const path = `components[${i}]`
    if (!isObject(c)) return fail(`${path} must be an object`)
    for (const key of Object.keys(c)) if (!COMPONENT_KEYS.includes(key)) fail(`${path}.${key} is not a known field`)

    // ids are what saved canvases point at, so a duplicate would make two parts one
    if (typeof c.id !== 'string') fail(`${path}.id must be a string`)
    else if (seen.has(c.id)) fail(`${path}.id "${c.id}" is duplicated`)
    else seen.add(c.id)
    const name = typeof c.id === 'string' ? `${path} (${c.id.slice(0, 40)})` : path

    if (!isText(c.title) || c.title.length > TITLE_MAX) fail(`${name}.title must be a non-empty string of at most ${TITLE_MAX} characters`)
    if (!isText(c.summary) || c.summary.length > SUMMARY_MAX) fail(`${name}.summary must be a non-empty string of at most ${SUMMARY_MAX} characters`)
    if (typeof c.category !== 'string' || !categoryIds.has(c.category)) fail(`${name}.category must be one of the categories`)
    // docs is required for a service and refused on a block: a block is a generic idea with no single official page,
    // while every service must let a reader check its name where the provider publishes it
    if (c.provider === null) {
      if (c.docs !== undefined) fail(`${name}.docs is not allowed on a generic block`)
      // the behaviour lives on the block, because the same settings apply whichever cloud service fills it
      if (!ROLES.includes(c.role)) fail(`${name}.role must be one of ${ROLES.join(', ')}`)
      const props = checkProps(c.props, name, fail)
      checkModel(c.model, name, props, fail)
      const required = [...(REQUIRED_PROPS_BY_ROLE[c.role] || []), ...(REQUIRED_PROPS_BY_BLOCK[c.id] || [])]
      for (const key of required) if (!props.has(key)) fail(`${name}.props must declare "${key}" (the simulator reads it)`)
    } else if (!isOfficialDocsUrl(c.docs)) {
      fail(`${name}.docs must be an https link of at most ${DOCS_MAX} characters on an official provider domain (${DOCS_PREFIXES.join(' ')})`)
    }
    if (c.retired !== undefined && typeof c.retired !== 'boolean') fail(`${name}.retired must be true or false when present`)

    // lowercase and unique so the browser's search can compare them without normalising and a word is never listed twice
    if (!Array.isArray(c.aliases) || c.aliases.length > ALIASES_MAX) fail(`${name}.aliases must be an array of at most ${ALIASES_MAX} items`)
    else {
      const words = new Set()
      c.aliases.forEach((a, j) => {
        if (!isText(a) || a !== a.trim() || a !== a.toLowerCase()) fail(`${name}.aliases[${j}] must be a lowercase, trimmed, non-empty string`)
        else if (words.has(a)) fail(`${name}.aliases[${j}] "${a}" is duplicated`)
        else words.add(a)
      })
    }

    // the two levels: a block has no provider and no block; a service has both, and its block must exist
    if (c.provider === null) {
      if (typeof c.id === 'string' && !NAME_REGEX.test(c.id)) fail(`${name}.id of a generic block must match ${NAME_REGEX.source}`)
      if (c.block !== null) fail(`${name}.block must be null for a generic block`)
    } else if (typeof c.provider !== 'string' || !providerIds.has(c.provider)) {
      fail(`${name}.provider must be null or one of the providers`)
    } else {
      // the id starts with the provider so ids from different clouds can never collide
      if (typeof c.id === 'string' && !(c.id.startsWith(`${c.provider}.`) && NAME_REGEX.test(c.id.slice(c.provider.length + 1)))) {
        fail(`${name}.id of a service must look like ${c.provider}.<name>`)
      }
      if (typeof c.block !== 'string' || !blockIds.has(c.block)) fail(`${name}.block must be the id of a generic block`)
      // a service uses its block's behaviour, so a second copy here could only disagree with it
      for (const key of ['role', 'props', 'model']) if (c[key] !== undefined) fail(`${name}.${key} is not allowed on a service (it uses its block's)`)
    }
  })
  return errors
}

module.exports = { validateComponents, NAME_REGEX, DOCS_PREFIXES, ROLES }
