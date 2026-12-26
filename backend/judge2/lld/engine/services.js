// The numbers of one cloud service: services.yaml checked against capacity.yaml and laid over it, once at load.
// Why its own file: the engine's models and the runtime's latency table both read a service's numbers, from one check.
'use strict'

const fs = require('fs')
const path = require('path')
const YAML = require('yaml')

const read = (...file) => fs.readFileSync(path.join(__dirname, ...file), 'utf8')
// Why the groups of capacity.yaml: a number keeps its place when a service's replaces it
const GROUPS = ['throughput', 'latency', 'concurrency', 'limits', 'cost_model']
// Why a huge number and not Infinity: "no documented limit" must never fill up, and Infinity would be refused by the
// engine's own check (steady.js finite) and become null in the JSON the Python world gets
const UNLIMITED = 1e12
const DATE = /^\d{4}-\d{2}-\d{2}$/
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const isText = (v) => typeof v === 'string' && v !== ''
const isPage = (url) => typeof url === 'string' && url.startsWith('https://')

const groupOf = (kind, key) => GROUPS.find((g) => kind[g] && Object.hasOwn(kind[g], key))

// One replaced number's problems. Why a source on every one: a verdict built on it must point at a public page
function leafProblems(leaf, base, where) {
  if (!isObject(leaf)) return [`${where}: expected a number with its source`]
  const found = []
  const unlimited = leaf.unlimited === true && leaf.value === undefined
  if (!unlimited && !(typeof leaf.value === 'number' && Number.isFinite(leaf.value) && leaf.value >= 0)) found.push(`${where}.value: expected a number, or unlimited: true`)
  // Why the same unit: the engine compares the same demand with either number
  if (leaf.unit !== base.unit) found.push(`${where}.unit: the kind measures it in "${base.unit}"`)
  if (!isPage(leaf.source) || !DATE.test(leaf.read)) found.push(`${where}.source: needs a https source and the date it was read`)
  if (typeof leaf.estimate !== 'boolean' || (leaf.estimate && !isText(leaf.reasoning))) found.push(`${where}.estimate: expected true or false, and a reasoning on an estimate`)
  return found
}

function standbyProblems(s, where) {
  if (!isObject(s)) return [`${where}: expected failover_s, spans_zones, estimate, basis and sources`]
  const found = []
  if (!(typeof s.failover_s === 'number' && s.failover_s >= 0)) found.push(`${where}.failover_s: expected seconds, 0 or more`)
  if (typeof s.spans_zones !== 'boolean') found.push(`${where}.spans_zones: expected true or false`)
  if (typeof s.estimate !== 'boolean' || (s.estimate && !isText(s.basis))) found.push(`${where}.estimate: expected true or false, and a basis on an estimate`)
  const good = (x) => isObject(x) && isPage(x.url) && DATE.test(x.read_on) && isText(x.says)
  if (!Array.isArray(s.sources) || !s.sources.length || !s.sources.every(good)) found.push(`${where}.sources: needs url, read_on and says`)
  return found
}

// doc: services.yaml parsed; kinds: capacity.yaml's; blocks: component id -> kind (components.json).
// -> Map(id -> { kind, numbers: { key: value }, table: the kind with the service's numbers, standby }). Every problem of
// the file in one error, as a mistake here would otherwise silently leave the kind's number in place.
function readServices(doc, kinds, blocks) {
  if (!isObject(doc) || doc.version !== 1 || !isObject(doc.services)) throw new Error('services.yaml: expected version: 1 and a services map')
  const problems = []
  const services = new Map()
  for (const [id, raw] of Object.entries(doc.services)) {
    const kind = Object.hasOwn(blocks, id) ? blocks[id] : null
    if (!kind || !Object.hasOwn(kinds, kind)) { problems.push(`${id}: is not a component with numbers in capacity.yaml`); continue }
    if (!isObject(raw) || !(raw.numbers || raw.built_in_standby)) { problems.push(`${id}: expected numbers or built_in_standby`); continue }
    const table = { ...kinds[kind] }
    const numbers = {}
    for (const [key, leaf] of Object.entries(raw.numbers || {})) {
      const group = groupOf(kinds[kind], key)
      if (!group) { problems.push(`${id}.${key}: ${kind} has no number ${key}`); continue }
      problems.push(...leafProblems(leaf, kinds[kind][group][key], `${id}.${key}`))
      numbers[key] = leaf.unlimited ? UNLIMITED : leaf.value
      table[group] = { ...table[group], [key]: { ...leaf, value: numbers[key] } }
    }
    const s = raw.built_in_standby
    if (s !== undefined) problems.push(...standbyProblems(s, `${id}.built_in_standby`))
    services.set(id, { kind, numbers, table, standby: s ? Object.freeze({ failoverS: s.failover_s, spansZones: s.spans_zones }) : null })
  }
  if (problems.length) throw new Error(`services.yaml: ${problems.join('; ')}`)
  return services
}

const KINDS = YAML.parse(read('..', 'capacity.yaml')).kinds
// Why from components.json: it is the one list of ids, and says which kind each is. The browser's build serves a copy
// of only the ids and kinds under the same file name (scripts/build-lld-browser-data.js)
const BLOCKS = Object.fromEntries(JSON.parse(read('..', '..', '..', '..', 'content', 'components.json')).components.map((c) => [c.id, c.block]))
// Why at load, once: every part of every design and sub-test asks
const SERVICES = readServices(YAML.parse(read('..', 'services.yaml')), KINDS, BLOCKS)

// The service of a part spec, or null. Why the kind too: a component id that names another kind of block says nothing
// about this part's numbers
function serviceOf(spec) {
  const service = spec.component ? SERVICES.get(spec.component) : undefined
  return service && service.kind === spec.kind ? service : null
}

module.exports = { readServices, serviceOf, SERVICES, KINDS, UNLIMITED }
