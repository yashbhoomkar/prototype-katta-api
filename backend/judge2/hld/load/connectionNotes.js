'use strict'
// Why this file exists: every copy of a server or worker keeps connections open to its database or cache, and a big app tier can
// pass what one node takes long before requests a second does. The judge has no connection pooler part, so a correct drawing
// could not fix a failure: this only writes a NOTE (40-REALISTIC-COMPONENTS.md, batch C). No test, verdict, stage or cost reads it.
const { capacityOf } = require('./capacity')

// Why 10: the default of common connection pools, so it is what an app keeps when nobody tunes it: HikariCP `maximumPoolSize`
// 10 (https://github.com/brettwooldridge/HikariCP#gear-configuration-knobs-baby) and node-postgres `max` 10
// (https://node-postgres.com/apis/pool).
const POOL_PER_COPY = 10
// Why only these two roles: their copies are long-lived processes that keep a pool. Functions, managed services and clients do not
const CALLER_WORDS = Object.freeze({ server: 'server', worker: 'worker' })

// Why by hand and not toLocaleString: the browser and the server must print the same text whatever locale data they carry
const commas = (n) => String(n).replace(/\B(?=(\d{3})+$)/g, ',')

// Why one pass over the arrows: each arrow is looked at once, however many callers and targets the drawing has
function callersByTarget(design) {
  const parts = new Map(design.parts.map((p) => [p.id, p]))
  const byTarget = new Map()
  for (const { from, to } of design.arrows) {
    const caller = parts.get(from)
    if (!Object.hasOwn(CALLER_WORDS, caller.role)) continue
    const target = parts.get(to)
    if (!byTarget.has(target)) byTarget.set(target, [])
    byTarget.get(target).push(caller)
  }
  return byTarget
}

// Why words built from the callers: the note must name what the reader drew (servers, workers or both)
function noteText(target, callers, copies, total, limit) {
  const words = Object.values(CALLER_WORDS).filter((w) => callers.some((c) => c.role === w))
  const many = words.map((w) => `${w}s`).join(' and ')
  const one = words.join(' and ')
  const cache = target.role === 'cache'
  // Why the label only when it differs from the id: the loader fills a missing name with the id, which is not the reader's wording
  const where = target.name === target.id ? `this ${cache ? 'cache' : 'database'}` : target.name
  // Why no pooler advice for a cache: connection poolers sit in front of databases
  const advice = cache ? `give each ${one} a smaller pool` : `put a connection pooler in front, or give each ${one} a smaller pool`
  return `${commas(copies)} ${many} keep about ${commas(total)} connections open to each node of ${where}; one node takes ${commas(limit)}. This is not a failure. In real life, ${advice}.`
}

// Why per node and not per shard or replica: any copy may talk to every node, so adding shards or replicas does not lower the count.
// Returns warnings in the result's own shape.
function connectionNotes(design, capacity) {
  const notes = []
  for (const [target, callers] of callersByTarget(design)) {
    // Why null is skipped: a kind without max_connections (a key-value table, a queue) is not reached over kept connections
    const limit = target.capKind === null ? null : capacityOf(capacity, target.capKind, 'max_connections', target.sizes)
    if (limit === null) continue
    const copies = callers.reduce((sum, c) => sum + c.units, 0)
    const total = copies * POOL_PER_COPY
    // Why strictly more: a node that is exactly full still takes every connection
    if (total > limit.perUnit) notes.push({ code: 'many_connections', part: target.id, message: noteText(target, callers, copies, total, limit.perUnit) })
  }
  return notes
}

module.exports = { connectionNotes, POOL_PER_COPY }
