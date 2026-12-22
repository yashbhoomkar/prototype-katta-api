'use strict'
// Why this file exists: a visible test's result carries the reader's own values (bodies, logs, errors), which the reader's
// code controls, so every free value is cut to a bounded size before it is sent or stored.

const LIMITS = Object.freeze({ text: 1000, items: 50, depth: 8 })

// Why the same cut twice gives the same result: the API redacts again what the runner already redacted
const capText = (s, max = LIMITS.text) => (s.length > max ? `${s.slice(0, max)}…` : s)

// Any JSON value, bounded in string length, list and object size and depth.
function cap(value, depth = 0) {
  if (typeof value === 'string') return capText(value)
  if (value === null || typeof value !== 'object') return value
  if (depth >= LIMITS.depth) return '…'
  if (Array.isArray(value)) return value.slice(0, LIMITS.items).map((v) => cap(v, depth + 1))
  // Why fromEntries: a key named __proto__ from a reader's response stays a plain key
  return Object.fromEntries(Object.entries(value).slice(0, LIMITS.items).map(([k, v]) => [capText(k, 200), cap(v, depth + 1)]))
}

module.exports = { cap, capText, LIMITS }
