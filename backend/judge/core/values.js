'use strict'
// Why this file exists: values that cross a call, a store, a cache or a topic are copied like data sent over a
// network (JUDGE.md 4), and stores compare values by content. Both need small shared helpers.

// Copy by JSON: the values are JSON already (the Python side dumps them), and a copy that shares nothing with the
// original is the whole point (changing an object after storing it must not change the stored row).
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))

// Equality by content, so find(total=25) matches 25 and 25.0 alike and lists compare element by element.
const deepEqual = (a, b) => {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const ka = Object.keys(a)
  if (ka.length !== Object.keys(b).length) return false
  for (const k of ka) if (!Object.prototype.hasOwnProperty.call(b, k) || !deepEqual(a[k], b[k])) return false
  return true
}

// A string that is the same for equal values, to use as a Map key for keys and index entries. Strings are
// prefixed so the string "1" and the number 1 stay different keys; objects are keyed by their JSON.
const keyOf = (value) => (typeof value === 'string' ? `s${value}` : JSON.stringify(value))

module.exports = { clone, deepEqual, keyOf }
