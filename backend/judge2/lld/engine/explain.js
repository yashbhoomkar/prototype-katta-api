// The engine's findings in words a reader can act on (23 section 6): the part by its name, what ran out, by how much,
// and what in their own files causes it when the meter knows. Why apart: the tests decide pass or fail, this only says why.
'use strict'

const { SLEEP } = require('../meter/costs')

// Why rounded: every number is an estimate from a sample, and whole numbers are enough to act on
const fmt = (n) => (n >= 10 ? Math.round(n) : Math.round(n * 10) / 10).toLocaleString('en-US')
const percent = (share) => (share === Infinity ? 'far over 100 %' : `${fmt(share * 100)} %`)
// Why these endings: the nouns are reads, writes, commands, requests, messages, searches and copies (models.js)
const singular = (word) => word.replace(/ies$/, 'y').replace(/(ch|sh)es$/, '$1').replace(/s$/, '')
const plural = (n, word) => `${fmt(n)} ${n === 1 ? singular(word) : word}`

// What the pool counts, in the reader's words
const nounOf = (design, pool) => (pool.pool === 'bytes' ? 'bytes' : design.parts.get(pool.part).model.nouns[pool.pool] ?? design.parts.get(pool.part).model.nouns.all)

// "a link_server copy", "a links_db replica": the reader's word for one unit
const UNIT_WORDS = Object.freeze({ server: 'copy', worker: 'copy', 'load-balancer': 'node', cache: 'node', 'sql-database': 'instance', 'document-database': 'instance' })
const unitWord = (part) => UNIT_WORDS[part.kind] || 'node'

// Where the reader's code makes the calls of one pool, as " (link_server.py lines 41, 44)", or ''.
// `operations`: only the statements that start with one of them, so an open's message does not point at a create's line
function lines(design, costs, pool, operations) {
  const part = design.parts.get(pool.part)
  const found = costs.queries.filter((q) => q.part === pool.part && q.file && (pool.pool === 'all' || part.model.pool(q.statement.trim()) === pool.pool) &&
    (!operations || operations.has(q.statement.trim().split(/\s+/)[0].toUpperCase())))
  const files = new Map()
  for (const q of found) {
    if (!files.has(q.file)) files.set(q.file, new Set())
    files.get(q.file).add(q.line)
  }
  const text = [...files].map(([file, at]) => `${file} ${at.size === 1 ? 'line' : 'lines'} ${[...at].sort((a, b) => a - b).slice(0, 3).join(', ')}`)
  return text.length ? ` (${text.join('; ')})` : ''
}

// Why a cache answers so little: the two things the reader sets that decide it, when the meter saw them
function cacheWhy(cache) {
  if (cache.ttlSeconds !== null && cache.ttlSeconds < 3600) return ` Its entries live only ${fmt(cache.ttlSeconds)} s.`
  if (cache.memoryBytes !== null) return ` It has ${fmt(cache.memoryBytes / 2 ** 20)} MB of memory.`
  return ''
}

// What in the design puts the load on a pool: the endpoint that sends it most, and how many calls each request makes.
// `emptied`: the cache was just emptied, so its own settings are not why it misses
function cause(design, costs, result, pool, { emptied = false } = {}) {
  const mine = (r) => r.part === pool.part && (pool.pool === 'bytes' || pool.pool === 'slots' || design.parts.get(r.part).model.pool(r.operation) === pool.pool)
  const on = (rows) => rows.reduce((sum, r) => (mine(r) ? sum + r.count : sum), 0)
  const top = result.endpoints.map((e) => ({ e, rate: e.rps * on([...e.calls, ...e.after]) })).reduce((a, b) => (b.rate > a.rate ? b : a), { rate: 0 })
  if (!top.e) return ''
  const { e } = top
  const noun = nounOf(design, pool)
  // Why compared with the hit path: a write made on every request is not the misses' doing
  const cached = e.cache && e.cache !== pool.part && e.missCalls && on(e.missCalls) > on(e.hitCalls || [])
  const rows = cached ? e.missCalls : [...e.calls, ...e.after]
  const each = on(rows)
  // Why bytes apart: the pool counts them, not calls, so "1 byte of lb" would say nothing
  if (pool.pool === 'bytes') {
    const kb = rows.filter(mine).reduce((sum, r) => sum + r.count * r.bytes, 0) / 1000
    const carries = `${fmt(Math.max(1, Math.round(kb)))} KB through ${pool.part}`
    return cached ? ` Each ${e.name} that misses ${e.cache} carries ${carries}, and ${percent(1 - e.hit)} miss.` : ` Each ${e.name} carries ${carries}.`
  }
  // Why nothing to say at one call of the request itself: the peak is then simply more than the units take
  if (!cached && each <= 1 && ['server', 'load-balancer'].includes(design.parts.get(pool.part).kind)) return ''
  // Why upper case on both sides: a document call is "find" in the rows and the statement's first word in the queries
  const operations = new Set(rows.filter(mine).map((r) => r.operation.toUpperCase()))
  const calls = `${plural(Math.max(1, Math.round(each)), noun)} of ${pool.part}${lines(design, costs, pool, operations)}`
  if (!cached) return ` Each ${e.name} makes ${calls}.`
  const cache = costs.caches.find((c) => c.part === e.cache)
  return ` Each ${e.name} that misses ${e.cache} makes ${calls}, and ${percent(1 - e.hit)} miss.${!emptied && e.hit < 0.8 ? cacheWhy(cache) : ''}`
}

// One pool past what it takes.
function overload(design, costs, result, pool, options) {
  const part = design.parts.get(pool.part)
  // Why apart: "it takes 0" says less than that nothing is left of it
  if (pool.capacity === 0) return `${pool.part}: no ${unitWord(part)} is left.`
  if (pool.pool === 'row') {
    return `${pool.part}: one much-read key is changed ${fmt(pool.demand)} times a second, and one row takes ${fmt(pool.capacity)} changes a second (${percent(pool.busy)} busy). A read changes a row in your code${lines(design, costs, { part: pool.part, pool: 'write' }, new Set(['UPDATE']))}: count elsewhere, or do not write on a read.`
  }
  if (pool.pool === 'slots') return `${pool.part}: ${fmt(pool.demand)} requests wait at once and its copies hold ${fmt(pool.capacity)}. Slow calls fill it.`
  if (part.model.consumer && pool.pool === 'all') {
    return `${pool.part}: ${fmt(pool.demand)} ${part.model.nouns.all} a second arrive and it takes ${fmt(pool.capacity)} (${percent(pool.busy)} busy).${perMessage(design, result, pool.part)}`
  }
  const hot = pool.hot && pool.hot.demand / pool.hot.capacity >= pool.demand / pool.capacity ? pool.hot : null
  const seen = hot || pool
  const who = hot ? `${pool.part}, the ${unitWord(part)} with one much-read key` : pool.part
  return `${who}: ${fmt(seen.demand)} ${nounOf(design, pool)} a second arrive and it takes ${fmt(seen.capacity)} (${percent(pool.busy)} busy).${cause(design, costs, result, pool, options)}`
}

// " Each message makes 40 writes of links_db." for a queue reader
function perMessage(design, result, name) {
  const consumer = result.consumers.find((c) => c.part === name)
  if (!consumer || !consumer.calls.length) return ''
  // Why added up: an insert and an update are both writes to the reader
  const counts = new Map()
  for (const row of consumer.calls) {
    const target = design.parts.get(row.part)
    // Why left out here and said below: a sleep is not a call of a part
    if (!target) continue
    const noun = target.model.nouns[target.model.pool(row.operation)] ?? target.model.nouns.all
    const key = `${row.part} ${noun}`
    counts.set(key, { part: row.part, noun, count: (counts.get(key)?.count || 0) + row.count })
  }
  const calls = [...counts.values()].map((c) => `${plural(Math.max(1, Math.round(c.count)), c.noun)} of ${c.part}`)
  const slept = consumer.calls.filter((r) => r.part === SLEEP).reduce((ms, r) => ms + r.count, 0)
  return `${calls.length ? ` Each message makes ${calls.join(' and ')}.` : ''}${slept ? ` Each message also sleeps ${fmt(slept)} ms (time.sleep in your code).` : ''}`
}

// An endpoint over its speed target: the part that takes most of the time, and why.
function tooSlow(design, costs, result, e, target) {
  if (e.over) return `${e.name} cannot answer within ${fmt(target)} ms. ${overload(design, costs, result, result.pools.find((p) => p.part === e.over && p.busy > 1))}`
  const time = (row) => {
    const model = design.parts.get(row.part).model
    const kind = model.pool(row.operation)
    const typical = model.typical[kind] ?? model.typical.all
    return { row, typical, worst: model.p99[kind] ?? model.p99.all, total: row.count * typical + (model.p99[kind] ?? model.p99.all) - typical }
  }
  const top = e.missCalls && e.hit < 0.99 ? e.missCalls : e.calls
  // Why first: a sleep longer than the rest is what to take out, and it is no part's time
  const slept = e.calls.filter((r) => r.part === SLEEP).reduce((ms, r) => ms + r.count, 0)
  if (slept > e.p99 / 2) return `${e.name}: the 99th percentile is ${fmt(e.p99)} ms, over the ${fmt(target)} ms target. Your code sleeps ${fmt(slept)} ms in each request (time.sleep), and the caller waits for it.`
  const slowest = top.filter((r) => design.parts.has(r.part)).map(time).reduce((a, b) => (b.total > a.total ? b : a))
  return `${e.name}: the 99th percentile is ${fmt(e.p99)} ms, over the ${fmt(target)} ms target. Most of it is ${slowest.row.part}: ${plural(Math.max(1, Math.round(slowest.row.count)), 'calls')} of about ${fmt(slowest.typical)} ms, ${fmt(slowest.worst)} ms at worst.`
}

module.exports = { fmt, percent, plural, overload, tooSlow, unitWord, perMessage, lines }
