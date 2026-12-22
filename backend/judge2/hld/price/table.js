'use strict'
// Why this file exists: prices/<cloud>.yaml (aws, azure, gcp) is typed by hand from public pages, so a typo (a misspelt `bill`, a price in the wrong
// field, a row with no source) must stop the judge at load, not show a wrong "$ / month" to a reader. It turns the parsed file
// into a frozen PriceTable and checks the promises the plan makes (22 section 10, H9b): every row carries its source URL and the
// date it was read, a table-level date, and every kind the judge knows has a row. A price may be null only with a note saying why.
// It takes the parsed document, not a file, so the browser (bundled text) and Node (a file read) share it, like load/capacity.js.
const { problemList } = require('../load/errors')
const { deepFreeze } = require('../load/freeze')

// Why a closed list: `bill` says how a line turns the drawing and the problem into a quantity (price/cost.js implements each), so a
// new way to bill is new code and a row cannot invent one by spelling.
const BILLS = ['unit_hour', 'part_hour', 'part_month', 'ops', 'gb_month', 'not_counted']
// Why two values: a stored amount is billed either once per unit (each database instance has its own disk) or once per part (one
// shared volume); a third way would be new code in cost.js, so a row cannot invent one
const COPIES = ['units', 'once']
// Why a full ISO date: the meter shows when each price was read, and a later reader re-reads the page after that date
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
// Why https and a host check: the source is shown to the reader as a link, so it must be one; only the cloud's own pricing pages are sources.
// Why a closed list of clouds: one table per cloud (22 section 10, H9b), and each cloud's rows may only cite that cloud's own pages
const SOURCE_HOSTS = Object.freeze({ aws: 'aws.amazon.com', azure: 'azure.microsoft.com', gcp: 'cloud.google.com' })
const CLOUDS = Object.freeze(Object.keys(SOURCE_HOSTS))
const PATH_RE = /^[A-Za-z0-9._~\-/]+$/
const isSource = (url, host) => typeof url === 'string' && url.startsWith(`https://${host}/`) && PATH_RE.test(url.slice(`https://${host}/`.length))
// Why lower snake case: line ids are keys in the result's breakdown and in tests, so one spelling rule keeps them easy to match
const ID_RE = /^[a-z][a-z0-9_]*$/
// Why closed key lists (row, line, top level): a misspelt key (`usd ` or `per_op`) would otherwise be ignored silently and price
// a part wrong; the loader names any key it does not know
const ROW_KEYS = new Set(['canvas_kind', 'service', 'source', 'read_on', 'note', 'free', 'lines'])
const LINE_KEYS = new Set(['id', 'bill', 'unit', 'usd', 'per_ops', 'ops', 'request_units', 'copies', 'why'])
const TOP_KEYS = new Set(['version', 'cloud', 'region', 'region_name', 'basis', 'currency', 'label', 'read_on', 'hours_per_month', 'average_share_of_peak', 'kinds'])

// Why these three small checks: the loader validates a hand-written YAML file, so it must tell a missing value, an empty string
// and a non-number apart and name the row, instead of failing later inside the arithmetic
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const isText = (v) => typeof v === 'string' && v.trim() !== ''
const isNum = (v) => typeof v === 'number' && Number.isFinite(v)

// Why a function per line: a line's own rules depend on its `bill`, and a reviewer should read them in one place
function readLine(raw, where, problems) {
  if (!isObject(raw)) {
    problems.add(where, 'expected an object')
    return null
  }
  for (const key of Object.keys(raw)) if (!LINE_KEYS.has(key)) problems.add(`${where}.${key}`, `is not a known field (expected ${[...LINE_KEYS].join(', ')})`)
  if (!isText(raw.id) || !ID_RE.test(raw.id)) problems.add(`${where}.id`, 'expected a lower-case name such as instance_hours')
  if (!BILLS.includes(raw.bill)) problems.add(`${where}.bill`, `expected one of ${BILLS.join(', ')}`)
  if (!isText(raw.unit)) problems.add(`${where}.unit`, 'expected text saying what the price is per, as the cloud words it')
  // null is "not read"; a negative or text price is a typo
  if (raw.usd !== null && (!isNum(raw.usd) || raw.usd < 0)) problems.add(`${where}.usd`, 'expected a number from 0, or null when the price was not read')
  if (raw.bill === 'ops') {
    if (!Number.isInteger(raw.per_ops) || raw.per_ops < 1) problems.add(`${where}.per_ops`, 'expected a whole number from 1 (operations per priced unit, such as 1000000)')
    if (raw.ops !== undefined && (!Array.isArray(raw.ops) || raw.ops.length === 0 || raw.ops.some((o) => !isText(o)))) problems.add(`${where}.ops`, 'expected a non-empty list of op names such as [read]')
    // Why only true: left out already means "per call", so a second way to say it would only hide a typo
    if (raw.request_units !== undefined && raw.request_units !== true) problems.add(`${where}.request_units`, 'expected true, or leave it out')
  } else {
    if (raw.per_ops !== undefined) problems.add(`${where}.per_ops`, 'only an ops line has per_ops')
    if (raw.ops !== undefined) problems.add(`${where}.ops`, 'only an ops line has ops')
    if (raw.request_units !== undefined) problems.add(`${where}.request_units`, 'only an ops line has request_units')
  }
  if (raw.bill === 'gb_month') {
    if (!COPIES.includes(raw.copies)) problems.add(`${where}.copies`, `expected one of ${COPIES.join(', ')}`)
  } else if (raw.copies !== undefined) problems.add(`${where}.copies`, 'only a gb_month line has copies')
  // Why: a charge that is left out of the total must say why, or a reader cannot tell "forgotten" from "cannot be known"
  if (raw.bill === 'not_counted') {
    if (!isText(raw.why)) problems.add(`${where}.why`, 'a not_counted line must say why it is not in the total')
  } else if (raw.why !== undefined) problems.add(`${where}.why`, 'only a not_counted line has why')
  return {
    id: raw.id,
    bill: raw.bill,
    unit: raw.unit,
    usd: raw.usd ?? null,
    perOps: raw.bill === 'ops' ? raw.per_ops : null,
    ops: raw.bill === 'ops' && Array.isArray(raw.ops) ? [...raw.ops] : null,
    requestUnits: raw.request_units === true,
    copies: raw.bill === 'gb_month' ? raw.copies : null,
    why: raw.bill === 'not_counted' ? raw.why : null,
  }
}

// Why `requiredKinds` is passed in: the table must cover every kind capacity.yaml has, but this module must not read capacity.yaml
// itself (the judge hands the one it already built), and a test can hand a short list.
function buildPriceTable(doc, requiredKinds = []) {
  const problems = problemList('invalid_prices')
  if (!isObject(doc) || !isObject(doc.kinds)) {
    problems.add('(file)', 'expected an object with a `kinds` map')
    problems.throwIfAny()
  }
  for (const key of Object.keys(doc)) if (!TOP_KEYS.has(key)) problems.add(key, `is not a known field (expected ${[...TOP_KEYS].join(', ')})`)
  if (doc.version !== 1) problems.add('version', `expected 1, got ${JSON.stringify(doc.version)}`)
  for (const f of ['cloud', 'region', 'region_name', 'basis', 'currency']) if (!isText(doc[f])) problems.add(f, 'is required text')
  if (isText(doc.cloud) && !CLOUDS.includes(doc.cloud)) problems.add('cloud', `expected one of ${CLOUDS.join(', ')}`)
  // Why a host even for a bad cloud: every row is still checked, so one run of the loader names every problem
  const host = Object.hasOwn(SOURCE_HOSTS, doc.cloud) ? SOURCE_HOSTS[doc.cloud] : SOURCE_HOSTS.aws
  // Why exactly "estimate": the plan says the meter is labelled so, and the label travels with the numbers
  if (doc.label !== 'estimate') problems.add('label', 'expected "estimate"')
  if (!isText(doc.read_on) || !DATE_RE.test(doc.read_on)) problems.add('read_on', 'expected the date the table was read, as YYYY-MM-DD in quotes')
  if (!isNum(doc.hours_per_month) || doc.hours_per_month <= 0) problems.add('hours_per_month', 'expected a number above 0')
  if (!isNum(doc.average_share_of_peak) || doc.average_share_of_peak <= 0 || doc.average_share_of_peak > 1) problems.add('average_share_of_peak', 'expected a number above 0 and at most 1')

  const kinds = {}
  const canvasKinds = {}
  for (const [id, raw] of Object.entries(doc.kinds)) {
    const where = `kinds.${id}`
    if (!isObject(raw)) {
      problems.add(where, 'expected an object')
      continue
    }
    for (const key of Object.keys(raw)) if (!ROW_KEYS.has(key)) problems.add(`${where}.${key}`, `is not a known field (expected ${[...ROW_KEYS].join(', ')})`)
    if (!isText(raw.canvas_kind)) problems.add(`${where}.canvas_kind`, 'is required text')
    else if (Object.hasOwn(canvasKinds, raw.canvas_kind)) problems.add(`${where}.canvas_kind`, `"${raw.canvas_kind}" is already used by ${canvasKinds[raw.canvas_kind]}`)
    else canvasKinds[raw.canvas_kind] = id
    // service is null only for a row that is not billed (a client) or cannot be priced (an external service)
    if (raw.service !== null && !isText(raw.service)) problems.add(`${where}.service`, 'expected the service name, or null when no service is billed')
    if (!isText(raw.source) || !isSource(raw.source, host)) problems.add(`${where}.source`, `expected the public https://${host}/... page the prices were read from`)
    if (!isText(raw.read_on) || !DATE_RE.test(raw.read_on)) problems.add(`${where}.read_on`, 'expected the date the page was read, as YYYY-MM-DD in quotes')
    if (!isText(raw.note)) problems.add(`${where}.note`, 'is required: say what was read, and why when a price is missing')
    if (raw.free !== undefined && raw.free !== true) problems.add(`${where}.free`, 'expected true or leave it out')
    if (!Array.isArray(raw.lines)) {
      problems.add(`${where}.lines`, 'expected a list (it may be empty for a part that is not billed)')
      continue
    }
    const lines = []
    const seen = new Set()
    for (const [i, l] of raw.lines.entries()) {
      const line = readLine(l, `${where}.lines[${i}]`, problems)
      if (line === null) continue
      if (seen.has(line.id)) problems.add(`${where}.lines[${i}].id`, `"${line.id}" is used twice`)
      seen.add(line.id)
      lines.push(line)
    }
    if (raw.free === true && lines.length > 0) problems.add(`${where}.lines`, 'a free row has no lines')
    if (raw.free !== true && lines.length === 0 && raw.service !== null) problems.add(`${where}.lines`, 'a row with a service needs at least one line')
    kinds[id] = { id, canvasKind: raw.canvas_kind, service: raw.service, source: raw.source, readOn: raw.read_on, note: raw.note, free: raw.free === true, lines }
  }
  // Why every kind the judge knows: a part with no row would silently cost nothing, which is the lie this table exists to avoid
  for (const k of requiredKinds) if (!Object.hasOwn(kinds, k)) problems.add(`kinds.${k}`, 'is missing: the judge knows this kind, so the table needs a row for it (a null price with a note is allowed)')
  problems.throwIfAny()

  return deepFreeze({
    version: doc.version,
    cloud: doc.cloud,
    region: doc.region,
    regionName: doc.region_name,
    basis: doc.basis,
    currency: doc.currency,
    label: doc.label,
    readOn: doc.read_on,
    hoursPerMonth: doc.hours_per_month,
    averageShareOfPeak: doc.average_share_of_peak,
    kinds,
  })
}

module.exports = { buildPriceTable, BILLS, CLOUDS }
