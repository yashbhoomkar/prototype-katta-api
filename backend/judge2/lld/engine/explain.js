// The engine's findings in words a reader can act on (23 section 6): the part by its name, what ran out, by how much,
// and what in their own files causes it when the meter knows. Why apart: the tests decide pass or fail, this only says why.
'use strict'

const { SLEEP } = require('../meter/costs')
const { ROW_UNITS } = require('../meter/sqlPricing')
const { timeOf } = require('./models')

// Why rounded: every number is an estimate from a sample, and whole numbers are enough to act on
const fmt = (n) => (n >= 10 ? Math.round(n) : Math.round(n * 10) / 10).toLocaleString('en-US')
const percent = (share) => (share === Infinity ? 'far over 100 %' : `${fmt(share * 100)} %`)
// Why these endings: the nouns are reads, writes, commands, requests, messages, searches and copies (models.js)
const singular = (word) => word.replace(/ies$/, 'y').replace(/(ch|sh)es$/, '$1').replace(/s$/, '')
const plural = (n, word) => `${fmt(n)} ${n === 1 ? singular(word) : word}`

// What the pool counts, in the reader's words
const nounOf = (design, pool) => (pool.pool === 'bytes' ? 'bytes' : design.parts.get(pool.part).model.nouns[pool.pool] ?? design.parts.get(pool.part).model.nouns.all)

// "a link_server copy", "a links_db replica": the reader's word for one unit
const UNIT_WORDS = Object.freeze({ server: 'copy', worker: 'copy', 'load-balancer': 'node', cache: 'node', 'sql-database': 'instance', 'document-database': 'instance', 'key-value-store': 'partition' })
const unitWord = (part) => UNIT_WORDS[part.kind] || 'node'

// Why left out when unknown: a query of no told endpoint may be another endpoint's
const ranBy = (query, endpoint) => endpoint === undefined || (query.endpoints || []).includes(endpoint)

// Where the reader's code makes the calls of one pool, as " (link_server.py lines 41, 44)", or ''.
// `operations`: only the statements that start with one of them, so an open's message does not point at a create's line
// `endpoint`: only what its own sample requests ran, so it does not point at another endpoint's line either
function lines(design, costs, pool, operations, endpoint) {
  const part = design.parts.get(pool.part)
  // Why FOR UPDATE apart: it starts like a read and uses the primary as a write does
  const inPool = (statement) => pool.pool === 'all' || part.model.pool(statement) === pool.pool || (pool.pool === 'write' && /\bfor\s+update\b/i.test(statement))
  // Why the first word: a row's name may say more ("UPDATE in transaction")
  const verbs = operations && new Set([...operations].map((o) => o.split(' ')[0].toUpperCase()))
  const found = costs.queries.filter((q) => q.part === pool.part && q.file && ranBy(q, endpoint) && inPool(q.statement.trim()) &&
    (!verbs || verbs.has(q.statement.trim().split(/\s+/)[0].toUpperCase())))
  const files = new Map()
  for (const q of found) {
    if (!files.has(q.file)) files.set(q.file, new Set())
    files.get(q.file).add(q.line)
  }
  const text = [...files].map(([file, at]) => `${file} ${at.size === 1 ? 'line' : 'lines'} ${[...at].sort((a, b) => a - b).slice(0, 3).join(', ')}`)
  return text.length ? ` (${text.join('; ')})` : ''
}

// One line of at most 160 characters. Why cut: a long statement must not push the message off the screen
const shortSql = (statement) => { const line = statement.replace(/\s+/g, ' ').trim(); return line.length > 160 ? `${line.slice(0, 157)}...` : line }

// The statements that load a SQL pool, the first two. Why: "4 writes of db (line 12)" does not say which statement ran
function statements(design, costs, pool, operations, endpoint) {
  const part = design.parts.get(pool.part)
  if (part.kind !== 'sql-database') return ''
  const verbs = new Set([...operations].map((o) => o.split(' ')[0]))
  const ran = [...new Set(costs.queries.filter((q) => q.part === pool.part && ranBy(q, endpoint) && verbs.has(q.statement.trim().split(/\s+/)[0].toUpperCase())).map((q) => shortSql(q.statement)))]
  return ran.length ? ` It ran: ${ran.slice(0, 2).join(' ; ')}` : ''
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
  // Why units for the choice: the endpoint that loads the pool most may send few, large statements
  const load = (rows) => rows.reduce((sum, r) => (mine(r) ? sum + r.count * (r.units ?? 1) : sum), 0)
  const top = result.endpoints.map((e) => ({ e, rate: e.rps * load([...e.calls, ...e.after]) })).reduce((a, b) => (b.rate > a.rate ? b : a), { rate: 0 })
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
  const calls = `${plural(Math.max(1, Math.round(each)), noun)} of ${pool.part}${lines(design, costs, pool, operations, e.name)}`
  const ran = statements(design, costs, pool, operations, e.name)
  if (!cached) return ` Each ${e.name} makes ${calls}.${manyRows(rows.filter(mine), design.parts.get(pool.part).model.rowUnits)}${ran}`
  const cache = costs.caches.find((c) => c.part === e.cache)
  return ` Each ${e.name} that misses ${e.cache} makes ${calls}, and ${percent(1 - e.hit)} miss.${!emptied && e.hit < 0.8 ? cacheWhy(cache) : ''}${manyRows(rows.filter(mine), design.parts.get(pool.part).model.rowUnits)}${ran}`
}

// Why said: the calls alone do not show why one statement that changes many rows fills a database
function manyRows(rows, rowUnits = ROW_UNITS) {
  // Why 2: a statement that changes a row or two is priced close to one, and needs no words
  // Why not a queue's: there a call's units are the messages it carries
  const big = rows.filter((r) => r.units >= 2 && r.kind !== 'queue')
  if (!big.length) return ''
  const units = Math.max(...big.map((r) => r.units))
  // Why the two forms: alone, the first row comes with the commit (1); in a transaction the COMMIT is counted apart
  const changed = big.some((r) => r.units === units && r.operation.endsWith('in transaction')) ? units / rowUnits : 1 + (units - 1) / rowUnits
  return ` A statement there changes about ${fmt(Math.round(changed))} rows, and each row costs the database work, not only the statement.`
}

// One much-used row past what it takes.
function hotRow(design, costs, pool) {
  const at = lines(design, costs, { part: pool.part, pool: 'write' }, new Set(['UPDATE', 'DELETE', 'SELECT']))
  const rate = `one row takes ${fmt(pool.capacity)} changes a second (${percent(pool.busy)} busy)`
  if (pool.heldMs) {
    return `${pool.part}: one much-read key is locked ${fmt(pool.demand)} times a second, and its row is held through a long transaction: about ${fmt(pool.heldMs)} ms from the first lock to the commit. The next request for it waits that long, so ${rate}. A read locks the row in your code${at}. Calls to other parts and sleeps inside the transaction keep it locked: move them out, change the row with one UPDATE, or do not write on a read.`
  }
  return `${pool.part}: one much-read key is changed ${fmt(pool.demand)} times a second, and ${rate}. A read changes a row in your code${lines(design, costs, { part: pool.part, pool: 'write' }, new Set(['UPDATE']))}: count elsewhere, or do not write on a read.`
}

// One pool past what it takes.
function overload(design, costs, result, pool, options) {
  const part = design.parts.get(pool.part)
  // Why apart: "it takes 0" says less than that nothing is left of it
  if (pool.capacity === 0) return `${pool.part}: no ${unitWord(part)} is left.`
  if (pool.pool === 'row') return hotRow(design, costs, pool)
  if (pool.pool === 'slots') return `${pool.part}: ${fmt(pool.demand)} requests wait at once and its copies hold ${fmt(pool.capacity)}. Slow calls fill it.`
  if (part.model.consumer && pool.pool === 'all') {
    return `${pool.part}: ${fmt(pool.demand)} ${part.model.nouns.all} a second arrive and it takes ${fmt(pool.capacity)} (${percent(pool.busy)} busy).${perMessage(design, result, pool.part)}`
  }
  const hot = pool.hot && pool.hot.demand / pool.hot.capacity >= pool.demand / pool.capacity ? pool.hot : null
  const seen = hot || pool
  const who = hot ? `${pool.part}, the ${unitWord(part)} with one much-read key` : pool.part
  // Why said, and last: a table's size is the partitions the reader set, and the number it takes does not say so. Not for
  // one much-read key: more partitions do not help it. The web reads the first sentence by its exact shape
  const units = part.kind === 'key-value-store' && !hot
    ? ` ${pool.part} has ${plural(part.perGroup, 'partitions')}, and one takes ${fmt(seen.capacity / part.perGroup)} ${nounOf(design, pool)} a second.` : ''
  return `${who}: ${fmt(seen.demand)} ${nounOf(design, pool)} a second arrive and it takes ${fmt(seen.capacity)} (${percent(pool.busy)} busy).${cause(design, costs, result, pool, options)}${units}`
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
    const typical = timeOf(model, row.operation, 'typical')
    const worst = timeOf(model, row.operation, 'p99')
    return { row, typical, worst, total: row.count * typical + worst - typical }
  }
  const top = e.missCalls && e.hit < 0.99 ? e.missCalls : e.calls
  // Why first: a sleep longer than the rest is what to take out, and it is no part's time
  const slept = e.calls.filter((r) => r.part === SLEEP).reduce((ms, r) => ms + r.count, 0)
  if (slept > e.p99 / 2) return `${e.name}: the 99th percentile is ${fmt(e.p99)} ms, over the ${fmt(target)} ms target. Your code sleeps ${fmt(slept)} ms in each request (time.sleep), and the caller waits for it.`
  const slowest = top.filter((r) => design.parts.has(r.part)).map(time).reduce((a, b) => (b.total > a.total ? b : a))
  return `${e.name}: the 99th percentile is ${fmt(e.p99)} ms, over the ${fmt(target)} ms target. Most of it is ${slowest.row.part}: ${plural(Math.max(1, Math.round(slowest.row.count)), 'calls')} of about ${fmt(slowest.typical)} ms, ${fmt(slowest.worst)} ms at worst.`
}

module.exports = { fmt, percent, plural, overload, tooSlow, unitWord, perMessage, lines, shortSql }
