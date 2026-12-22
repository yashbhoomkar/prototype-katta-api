// The LLD judge's own reading of the description's payload shapes (21-JUDGE-REWRITE.md section 3.2): does a real
// response body have the fields and types an endpoint states?
//
// Why its own matcher and not scripts/check-problem.js's: that one checks EXAMPLES, where an extra field is a typo and
// fails; a real response with an extra field passes (21 section 13, row 12, settled). Each judge also reads
// problem.yaml itself (23 section 1), so neither imports the other's or the script's code.
// Why types and required fields only, no lengths, patterns, ranges or enums: L-G01's words are "status, fields and
// types match the description" (23 section 7.1); the limits in a shape describe what a caller may send. Decided by
// Claude, owner to confirm.

// Why its own test: a list and null are objects to typeof, and neither is a JSON object
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

// Why a word, not the raw typeof: "expected a string, got a list" is what the reader needs to fix the field.
function describe(v) {
  if (v === null) return 'null'
  if (v === undefined) return 'nothing'
  if (Array.isArray(v)) return 'a list'
  if (typeof v === 'number') return Number.isInteger(v) ? 'an integer' : 'a number'
  return `a ${typeof v}`
}

// Why each type's own test: JSON has one number type, so integer is "a whole number", and a list or null is not an
// object although typeof says so.
const TYPE_TESTS = Object.freeze({
  string: (v) => typeof v === 'string',
  integer: (v) => Number.isInteger(v),
  number: (v) => typeof v === 'number' && Number.isFinite(v),
  boolean: (v) => typeof v === 'boolean',
  null: (v) => v === null,
  list: (v) => Array.isArray(v),
  object: (v) => isPlainObject(v),
})

// Why written out: the article differs (an integer, an object), and the message is read by the reader.
const EXPECTED = Object.freeze({ string: 'a string', integer: 'an integer', number: 'a number', boolean: 'a boolean', null: 'null', list: 'a list', object: 'an object' })

// Every way `value` differs from `shape`, as [{ at, message }]; empty when it matches. `at` is the field path from
// the body ("body.code", "body.items[2].id"), so a message points at the one field to fix.
// Why every problem and not the first: the reader fixes a response's shape in one go when all of them are listed.
function shapeProblems(shape, value, at = 'body', out = []) {
  const test = TYPE_TESTS[shape && shape.type]
  if (!test) {
    out.push({ at, message: `the description has no type ${JSON.stringify(shape && shape.type)} here` })
    return out
  }
  if (!test(value)) {
    out.push({ at, message: `expected ${EXPECTED[shape.type]}, got ${describe(value)}` })
    return out
  }
  if (shape.type === 'list' && shape.items) value.forEach((item, i) => shapeProblems(shape.items, item, `${at}[${i}]`, out))
  if (shape.type === 'object') {
    for (const [name, sub] of Object.entries(shape.fields || {})) {
      // Why undefined only: a field that is present with null is a wrong type, not a missing field
      if (value[name] === undefined) {
        if (!sub.optional) out.push({ at: `${at}.${name}`, message: 'required field is missing' })
      } else shapeProblems(sub, value[name], `${at}.${name}`, out)
    }
  }
  return out
}

module.exports = { shapeProblems, describe, isPlainObject }
