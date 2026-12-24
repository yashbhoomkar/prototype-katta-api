'use strict'
// Why this file exists: the context repo writes every value into the path (`/reviews/after/{after}`, `/days/{day}`), because it
// was thought that the judges have no query strings. They have, and the capacity sample can only fill a value that is not an id
// when it is a query parameter. The spec names those values and this moves them, in the endpoints, the work and all tests.
//   query: { "GET /homes/{home_id}/reviews/after/{after}": [after] }   ->   GET /homes/{home_id}/reviews?after=...

// Why these words go too: before the value they only lead to it, and "/reviews/after" without one says nothing
const LEAD = ['after', 'for']

// "GET /a/{x}/after/{after}", [after] -> { key: "GET /a/{x}", path, read: the old path as a pattern with the names as groups }
function moved(key, names) {
  const [method, old] = key.split(' '), kept = []
  for (const part of old.split('/')) {
    const name = (/^\{(\w+)\}$/.exec(part) || [])[1]
    if (!names.includes(name)) { kept.push(part); continue }
    if (LEAD.includes(kept.at(-1))) kept.pop()
  }
  for (const name of names) if (!old.includes(`{${name}}`)) throw new Error(`query: "${key}" has no {${name}}`)
  const path = kept.join('/')
  return { method, path, key: `${method} ${path}`, names, read: new RegExp(`^${old.replace(/\{(\w+)\}/g, '(?<$1>[^/]*)')}$`) }
}

// Changes `source` (source.js) in place
function toQuery(source, query) {
  const moves = new Map(Object.entries(query).map(([key, names]) => [key, moved(key, names)]))
  for (const [old, m] of moves) {
    const row = source.endpoints.find((e) => e.key === old)
    if (!row) throw new Error(`query: the statement has no "${old}"`)
    Object.assign(row, { key: m.key, path: m.path, query: m.names })
    source.work[m.key] = source.work[old]
    delete source.work[old]
  }
  const keys = source.endpoints.map((e) => e.key)
  if (new Set(keys).size < keys.length) throw new Error('query: two endpoints would have the same path; leave one of them as it is')

  // A request of a test: the values come out of the path it was written with
  const send = (step) => {
    const at = step.send.indexOf(' '), path = step.send.slice(at + 1)
    for (const m of moves.values()) {
      const found = m.method === step.send.slice(0, at) && m.read.exec(path)
      if (!found) continue
      const url = m.path.replace(/\{(\w+)\}/g, (_, name) => found.groups[name])
      return { send: `${m.method} ${url}`, query: Object.fromEntries(m.names.map((name) => [name, found.groups[name]])), ...Object.fromEntries(Object.entries(step).filter(([k]) => k !== 'send')) }
    }
    return step
  }
  // Why every value: a test names an endpoint in its load, its rule or its check
  const walk = (v) => {
    if (typeof v === 'string') return moves.has(v) ? moves.get(v).key : v
    if (Array.isArray(v)) return v.map(walk)
    if (!v || typeof v !== 'object') return v
    const step = typeof v.send === 'string' ? send(v) : v
    return Object.fromEntries(Object.entries(step).map(([k, x]) => [k, walk(x)]))
  }
  for (const judge of ['hld', 'lld']) for (const group of ['visible', 'hidden']) source[judge][group] = walk(source[judge][group])
}

module.exports = { toQuery }
