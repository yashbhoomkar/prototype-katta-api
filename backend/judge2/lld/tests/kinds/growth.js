// TestKind `growth` (L-G15): after the problem's horizon the data fits every store that keeps it, and the peak still
// holds with a cache that now sees that many more keys.
'use strict'

const { generate, run } = require('../retest')
const { evaluate, busiestPool } = require('../../engine/steady')
const { fmt, overload } = require('../../engine/explain')

const GIB = 2 ** 30
const INSERT = /^(insert|put|index|add)/i

// Rows the code adds beyond the records themselves: the problem's growth already counts one row per record.
// Why from the measured writes: a row added by every read grows the store with the traffic, not with the records
function extraBytes({ design, costs, goals }, name) {
  return costs.endpoints.reduce((sum, e) => {
    const inserts = [...e.calls, ...e.after].filter((r) => r.part === name && INSERT.test(r.operation))
    const rows = inserts.reduce((n, r) => n + r.count, 0)
    if (!rows) return sum
    const bytes = inserts.reduce((n, r) => n + r.count * r.bytes, 0) / rows
    // Why one less for a write endpoint: its first row is the record itself
    const perDay = goals.reads.has(e.endpoint)
      ? rows * ((goals.peakRps * e.share) / goals.peakToAverage) * 86400
      : Math.max(0, rows - 1) * goals.perDay
    return sum + perDay * goals.days * bytes
  }, 0)
}

// Why the create path: a part that only answers reads holds a copy, which may be partial
function writtenStores({ design, costs, goals }) {
  const written = new Set(costs.endpoints.filter((e) => !goals.reads.has(e.endpoint))
    .flatMap((e) => [...e.calls, ...e.after]).filter((r) => design.parts.get(r.part)?.model.pool(r.operation) !== 'read').map((r) => r.part))
  return [...written].filter((n) => design.parts.has(n)).sort()
}

function storageProblem(given) {
  const { design, costs, goals } = given
  const written = writtenStores(given)
  const stores = written.filter((n) => design.parts.get(n).model.store)
  const data = goals.records * goals.recordBytes
  for (const name of stores) {
    const part = design.parts.get(name)
    if (!part.model.groupBytes) continue
    const bytes = data + extraBytes(given, name)
    const room = part.model.groupBytes * part.groups
    if (bytes > room) return `${name}: after ${fmt(goals.days)} days it holds about ${fmt(bytes / GIB)} GB and takes ${fmt(room / GIB)} GB. Store less per request, or shard it.`
  }
  if (stores.length) return null
  // Why: with no store on the write path, the cache is the only copy of the records
  const cache = costs.caches.find((c) => written.includes(c.part) && c.memoryBytes !== null && data > c.memoryBytes)
  return cache ? `${cache.part} holds the only copy of the data: after ${fmt(goals.days)} days that is ${fmt(data / GIB)} GB, and it holds ${fmt(cache.memoryBytes / GIB)} GB.` : null
}

module.exports = {
  id: 'growth',
  paramsSchema: { type: 'object' },
  generate: (ctx) => generate(ctx),
  run: run((given) => {
    const full = storageProblem(given)
    if (full) return full
    const { design, costs, goals, params } = given
    const result = evaluate(design, costs, goals, { multiplier: params.multiplier, keys: goals.records })
    const top = busiestPool(result.pools)
    return top && top.busy > 1 ? `With ${fmt(goals.records / 1e6)} million records, after ${fmt(goals.days)} days: ${overload(design, costs, result, top)}` : null
  }),
}
