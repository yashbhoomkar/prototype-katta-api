'use strict'
// Why this file exists: the judge file names the problem's record types as text ("list[OrderItem]", JUDGE.md 8.1), and
// two places need them: the judge-file validator (is every type name known?) and the correctness stage (does a contract
// function's return value have the declared shape?, JUDGE.md 5.3). One parser means the two can never disagree on
// what a type text means. Plain JavaScript with no Node-only APIs, because the browser runs the same check.

// the builtin type names a judge file may use (JUDGE.md 8.1); `list` always carries its element type
const BUILTINS = ['str', 'int', 'number', 'bool', 'dict']
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

// Why a tiny hand parser and not a regex: "list[list[Item]]" nests, and an unknown or malformed text must give a reason
// that the validator can show. Returns { type } with type = { kind: 'builtin', name } | { kind: 'list', of } | { kind: 'named', name },
// or { error } with the reason.
const parseType = (text) => {
  if (typeof text !== 'string') return { error: 'must be a string' }
  const t = text.trim()
  if (t.startsWith('list[')) {
    if (!t.endsWith(']')) return { error: `"${t}" is missing its closing bracket` }
    const inner = parseType(t.slice(5, -1))
    return inner.error ? { error: inner.error } : { type: { kind: 'list', of: inner.type } }
  }
  if (BUILTINS.includes(t)) return { type: { kind: 'builtin', name: t } }
  if (t === 'list') return { error: 'a list needs its element type, as in list[str]' }
  if (!NAME.test(t)) return { error: `"${t}" is not a type (use str, int, number, bool, dict, list[...] or a type of the problem)` }
  return { type: { kind: 'named', name: t } }
}

// every named type a parsed type mentions, so the validator can check each is declared
const namedIn = (type, out = []) => {
  if (type.kind === 'named') out.push(type.name)
  else if (type.kind === 'list') namedIn(type.of, out)
  return out
}

const isPlainObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)

// Does a value have the declared type? Returns null when it does, else a short reason that names where it differs
// ("total: expected number, got a string"). Why only "required fields and kinds, extra fields are fine" (JUDGE.md 5.3):
// a problem lists the fields a result must have; what else a design returns is its own business.
// types: name -> { field: typeText }, from the judge file.
// Why a memo of parsed texts: a list of 1,000 records would otherwise parse the same field type 1,000 times; parsing
// depends on the text alone (names are looked up in `types` only when a value is checked), so one table serves every judge.
const parsedTexts = new Map()
const parseOnce = (text) => {
  let p = parsedTexts.get(text)
  if (!p) {
    p = parseType(text)
    parsedTexts.set(text, p)
  }
  return p
}
const mismatch = (value, typeText, types, path = '') => {
  const parsed = parseOnce(typeText)
  if (parsed.error) return `${path || 'the value'}: the judge's type "${typeText}" is not valid`
  return check(value, parsed.type, types, path)
}

const describe = (v) => (v === null ? 'null' : Array.isArray(v) ? 'a list' : typeof v === 'object' ? 'an object' : typeof v === 'string' ? 'a string' : typeof v === 'boolean' ? 'a boolean' : 'a number')
const at = (path) => path || 'the value'

const check = (value, type, types, path) => {
  switch (type.kind) {
    case 'builtin':
      switch (type.name) {
        case 'str':
          return typeof value === 'string' ? null : `${at(path)}: expected str, got ${describe(value)}`
        case 'int':
          return Number.isInteger(value) ? null : `${at(path)}: expected int, got ${describe(value)}`
        case 'number':
          return typeof value === 'number' && Number.isFinite(value) ? null : `${at(path)}: expected number, got ${describe(value)}`
        case 'bool':
          return typeof value === 'boolean' ? null : `${at(path)}: expected bool, got ${describe(value)}`
        default:
          return isPlainObject(value) ? null : `${at(path)}: expected dict, got ${describe(value)}`
      }
    case 'list': {
      if (!Array.isArray(value)) return `${at(path)}: expected a list, got ${describe(value)}`
      for (let i = 0; i < value.length; i++) {
        const bad = check(value[i], type.of, types, `${path}[${i}]`)
        if (bad) return bad
      }
      return null
    }
    default: {
      const fields = Object.hasOwn(types, type.name) ? types[type.name] : null
      if (!fields) return `${at(path)}: the judge has no type ${type.name}`
      if (!isPlainObject(value)) return `${at(path)}: expected ${type.name}, got ${describe(value)}`
      for (const [name, text] of Object.entries(fields)) {
        if (!Object.hasOwn(value, name)) return `${path ? `${path}: ` : ''}${type.name} is missing the field ${name}`
        const bad = mismatch(value[name], text, types, path ? `${path}.${name}` : name)
        if (bad) return bad
      }
      return null
    }
  }
}

module.exports = { BUILTINS, parseType, namedIn, mismatch }
