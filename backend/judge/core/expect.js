'use strict'
// Why this file exists: the `expect` step of JUDGE.md 5.3.1 compares the last result with what the test wrote: "a partial
// match ({status: "paid"}), a type ("$str"), or an error code ({error: "payment_failed"})". The matching is a pure
// function of two values, so it lives apart from the runner and is shared by the browser and the server.
const { deepEqual } = require('./values')

// the type words a test may write in place of a value; they are checked before "$name" is read as a remembered result,
// so no remembered name can hide one
const TYPE_WORDS = {
  $str: (v) => typeof v === 'string',
  $int: (v) => Number.isInteger(v),
  $number: (v) => typeof v === 'number' && Number.isFinite(v),
  $bool: (v) => typeof v === 'boolean',
  $list: (v) => Array.isArray(v),
  $dict: (v) => typeof v === 'object' && v !== null && !Array.isArray(v),
  $null: (v) => v === null,
  $any: () => true
}
const isTypeWord = (v) => typeof v === 'string' && Object.hasOwn(TYPE_WORDS, v)

// Why a tolerance: a reader who adds prices in floating point gets 0.30000000000000004 where the test wrote 0.3, and that is
// not a wrong answer. Relative 1e-9, and an absolute 1e-12 so values near zero are compared as well; two whole numbers are
// compared exactly (below). Anything but a number still has to be equal exactly (JUDGE.md 8.5).
const REL_TOLERANCE = 1e-9
const ABS_TOLERANCE = 1e-12
// Why whole numbers are exact: at 1.7e9 (a timestamp) the relative tolerance is above 1, so 1700000000 and 1700000001 would
// pass; two integers have no rounding error to forgive, so only a number with a fractional part gets the tolerance.
const sameNumber = (a, b) => a === b || (!(Number.isInteger(a) && Number.isInteger(b)) && Math.abs(a - b) <= Math.max(REL_TOLERANCE * Math.max(Math.abs(a), Math.abs(b)), ABS_TOLERANCE))

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)

const show = (v) => {
  const text = JSON.stringify(v)
  return text === undefined ? String(v) : text.length > 200 ? `${text.slice(0, 200)}...` : text
}

// Does `actual` satisfy `expected`? Returns null when it does, else { at, message } for the first difference.
// Objects match partially (every key the test wrote must match, extra keys are fine, nested the same way); lists must have
// the same length and match element by element; anything else must be equal by content (25 and 25.0 are one value).
const compare = (expected, actual, path = '') => {
  if (isTypeWord(expected)) return TYPE_WORDS[expected](actual) ? null : { at: path, message: `${path || 'the result'}: expected ${expected.slice(1)}, got ${show(actual)}` }
  if (isObject(expected)) {
    if (!isObject(actual)) return { at: path, message: `${path || 'the result'}: expected an object, got ${show(actual)}` }
    for (const key of Object.keys(expected)) {
      const here = path ? `${path}.${key}` : key
      if (!Object.hasOwn(actual, key)) return { at: here, message: `${here}: missing (expected ${show(expected[key])})` }
      const bad = compare(expected[key], actual[key], here)
      if (bad) return bad
    }
    return null
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return { at: path, message: `${path || 'the result'}: expected a list, got ${show(actual)}` }
    if (actual.length !== expected.length) return { at: path, message: `${path || 'the result'}: expected a list of ${expected.length}, got ${actual.length}` }
    for (let i = 0; i < expected.length; i++) {
      const bad = compare(expected[i], actual[i], `${path}[${i}]`)
      if (bad) return bad
    }
    return null
  }
  if (typeof expected === 'number' && typeof actual === 'number' && Number.isFinite(expected) && Number.isFinite(actual)) {
    return sameNumber(expected, actual) ? null : { at: path, message: `${path || 'the result'}: expected ${show(expected)}, got ${show(actual)}` }
  }
  return deepEqual(expected, actual) ? null : { at: path, message: `${path || 'the result'}: expected ${show(expected)}, got ${show(actual)}` }
}

module.exports = { compare, isTypeWord, TYPE_WORDS }
