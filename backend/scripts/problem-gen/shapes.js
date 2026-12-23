'use strict'
// Why this file exists: an author writes one short line for a field, and problem.yaml needs its shape, its description and
// a value for the example. One line keeps the three together, so they cannot disagree.
//   cents: "int 500..50000 = 5000 | The money put on the card, in cents"      name?: may be left out
//   text:  "str 1..280 = Hello | The text"      state: "enum open,closed = open | ..."      done: "bool = true | ..."
//   items: { list: { dish_id: "str = d-1 | ..." }, max: 50, about: "The dishes" }      (list: "str = a | ..." for plain values)
//          `more: [b, c]`: further values of the example, for a list whose rules want more than one
//   stop:  { object: { x: "int = 1 | ..." }, about: "..." }
const LINE = /^(str|int|num|bool|enum)(?: ([^=|]*?))?(?: ?= (.*?))? \| (.+)$/s
const TYPES = { str: 'string', enum: 'string', int: 'integer', num: 'number', bool: 'boolean' }

function parseLine(text, where) {
  const m = LINE.exec(text)
  if (!m) throw new Error(`${where}: cannot read "${text}"`)
  const [, kind, limits, sample, description] = m
  if (sample === undefined) throw new Error(`${where}: needs an example value ("= value")`)
  const shape = { type: TYPES[kind] }
  if (kind === 'enum') shape.enum = limits.split(',').map((s) => s.trim())
  else if (limits && limits.trim()) {
    const range = /^(-?[\d.]*?)\.\.(-?[\d.]*)$/.exec(limits.trim())
    if (!range) throw new Error(`${where}: "${limits}" is not a range`)
    const [low, high] = kind === 'str' ? ['min_length', 'max_length'] : ['min', 'max']
    if (range[1]) shape[low] = Number(range[1])
    if (range[2]) shape[high] = Number(range[2])
  }
  shape.description = description
  const example = kind === 'int' || kind === 'num' ? Number(sample) : kind === 'bool' ? sample === 'true' : sample
  return { shape, example }
}

// -> { shape, example } of one field
function field(spec, where) {
  if (typeof spec === 'string') return parseLine(spec, where)
  if (spec.list) {
    const items = typeof spec.list === 'string' ? parseLine(spec.list, where) : object(spec.list, where)
    const shape = { type: 'list', description: spec.about, items: items.shape }
    if (spec.min !== undefined) shape.min_items = spec.min
    if (spec.max !== undefined) shape.max_items = spec.max
    return { shape, example: spec.empty ? [] : [items.example, ...(spec.more || [])] }
  }
  if (spec.object) {
    const o = object(spec.object, where)
    return { shape: { type: 'object', description: spec.about, fields: o.shape.fields }, example: o.example }
  }
  throw new Error(`${where}: a field is a line, a list or an object`)
}

function object(fields, where = '') {
  const out = { shape: { type: 'object', fields: {} }, example: {} }
  for (const [key, spec] of Object.entries(fields)) {
    const name = key.replace(/\?$/, '')
    const { shape, example } = field(spec, `${where}.${name}`)
    out.shape.fields[name] = key.endsWith('?') ? { ...shape, optional: true } : shape
    out.example[name] = example
  }
  return out
}

module.exports = { field, object }
