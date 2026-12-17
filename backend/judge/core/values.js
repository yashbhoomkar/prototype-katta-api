'use strict'
// Why this file exists: values that cross a call, a store, a cache or a topic are copied like data sent over a
// network (JUDGE.md 4), and stores compare values by content. Both need small shared helpers.

// Copy by JSON: the values are JSON already (the Python side dumps them), and a copy that shares nothing with the
// original is the whole point (changing an object after storing it must not change the stored row).
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))

// a JSON object: not null and not a list (typeof alone calls both an object)
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)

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

// Why a canonical text and not plain JSON.stringify: a dict's key order is not part of its value, so {city, zip} and
// {zip, city} must be one key (a unique dict field, an index lookup, a cache key). Object keys are sorted as the text is
// built, in the one pass. undefined and non-JSON leaves are written as JSON.stringify would (null in a list, left out of an object).
const canonical = (v) => {
  if (v === null || typeof v !== 'object') return JSON.stringify(v)
  if (Array.isArray(v)) {
    let out = '['
    for (let i = 0; i < v.length; i++) out += (i ? ',' : '') + (canonical(v[i]) ?? 'null')
    return out + ']'
  }
  let out = '{'
  let first = true
  for (const k of Object.keys(v).sort()) {
    const text = canonical(v[k])
    if (text === undefined) continue
    out += (first ? '' : ',') + JSON.stringify(k) + ':' + text
    first = false
  }
  return out + '}'
}

// A string that is the same for equal values, to use as a Map key for keys and index entries. Strings are
// prefixed so the string "1" and the number 1 stay different keys; objects are keyed by their canonical text.
const keyOf = (value) => (typeof value === 'string' ? `s${value}` : canonical(value))

// Byte length of a text as UTF-8. Why bytes and not .length: the limits (JUDGE.md 5.3) are in bytes, and a text of
// 3-byte characters is three times its .length. Buffer is used when it exists (the server); the browser has no Buffer, so the same
// count is made by a loop. A text whose .length alone is over (a byte is at least a unit) or surely under (at most
// three bytes a unit) the limit needs no count at all, which keeps the check free for ordinary small messages.
const utf8Bytes = (s) => {
  if (typeof Buffer !== 'undefined') return Buffer.byteLength(s, 'utf8')
  let n = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 0x80) n += 1
    else if (c < 0x800) n += 2
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4
      i++
    } else n += 3
  }
  return n
}

// Why the two shortcuts first: most messages are far from the limit, and an exact count is only needed in the band between
const overBytes = (s, limit) => {
  if (s.length > limit) return true
  if (s.length * 3 <= limit) return false
  return utf8Bytes(s) > limit
}

// The longest start of a text that fits in `max` bytes of UTF-8, never cutting a character in two. Only the part that is kept is walked.
const utf8Prefix = (s, max) => {
  let bytes = 0
  let i = 0
  while (i < s.length) {
    const c = s.charCodeAt(i)
    let w = 3
    let units = 1
    if (c < 0x80) w = 1
    else if (c < 0x800) w = 2
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      w = 4
      units = 2
    }
    if (bytes + w > max) break
    bytes += w
    i += units
  }
  return { text: s.slice(0, i), bytes }
}

module.exports = { clone, isObject, deepEqual, keyOf, utf8Bytes, overBytes, utf8Prefix }
