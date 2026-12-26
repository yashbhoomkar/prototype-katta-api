'use strict'
// Why this file exists: costs (how much load each part gets) and H-G03 (can the work be done at all) must answer the same
// question the same way: for one endpoint and one serving part, WHICH parts do each row of the work, and before or after the
// answer. The problem says what must be done; the drawing may do it in any way that does it:
//   * work marked `later` is done by whatever picks it up (a queue's reader, or a worker that looks at a store), or, when nothing
//     does, by the server before it answers, and then its time and load count in the request
//   * work the request needs may sit behind a queue that keeps the message: the server waits for the reader's answer, so the
//     queue, the reader and the store all count in the request (one reader of a key's partition is one place that decides)
const { splitAtQueues, QUEUE_ROLES, READER_ROLES, STORE_ROLES, REDELIVERING_KINDS } = require('./graph')
const { costRowsFor } = require('../load/problemSpec')
const { OPTIONAL_ROLES } = require('./optionalRoles')
const { opFor } = require('../engine/ops')

// Why one call: a count of exactly one call of fixed size, for the calls a wait adds that the problem does not list
const ONCE = Object.freeze({ value: 1, factor: null, complement: false })

// Why the split is taken from `idx` (the drawing's arrows, or null when nothing can split): most drawings have no queue and no
// later work, and then what the server reaches is simply its calls
function placeWork(spec, endpointKey, idx, serving, calls, pathParts) {
  const { design, byId, out } = idx
  const rows = costRowsFor(spec, endpointKey).filter((r) => r.role !== 'server' && r.role !== 'cdn')
  const hasLater = rows.some((r) => r.later)
  const none = { direct: calls, readers: [], behind: [], read: [], queued: false, pickers: [], picked: [] }
  const split = out ? splitAtQueues(design, byId, out, serving, calls, pathParts, { pickUp: hasLater }) : none
  // Why only queues that keep a message: a reply can be waited for only if the work cannot vanish on the way
  const kept = split.queued ? splitAtQueues(design, byId, out, serving, calls, pathParts, { pickUp: hasLater, crosses: (id) => REDELIVERING_KINDS.has(byId.get(id).capKind) }) : null
  const waitPool = kept?.queued ? [...kept.behind, ...kept.read] : []

  // Why a store named by `or` must know the op: it stands in for a search engine only if it can search (engine/ops.js), else
  // the search would be counted as no load and no time at all
  const find = (pool, row, roles = [row.role, ...row.or]) => {
    for (const role of roles) {
      const ids = pool.filter((id) => byId.get(id).role === role && (role === row.role || !STORE_ROLES.has(role) || opFor(byId.get(id).capKind, row.op) !== null))
      if (ids.length > 0) return ids
    }
    return null
  }

  // Why by row: costs adds the rows up in the order the problem lists them. A row in neither map is not needed by this drawing
  const placed = new Map()
  const lacking = new Map()
  // calls a wait adds that no row of the problem names
  const extras = []
  let waited = false
  let handedOn = false
  const put = (row, ids, extra) => placed.set(row, { op: row.op, count: row.count, bytes: row.bytes ?? null, note: row.note ?? null, ids, later: false, reads: false, ...extra })
  const miss = (row, later) => lacking.set(row, { role: row.role, or: row.or, op: row.op, later })
  // a hand-off is a row that only puts the later work somewhere: it is needed only when something else does that work
  const isHandOff = (r) => hasLater && !r.later && [r.role, ...r.or].every((x) => QUEUE_ROLES.has(x))

  // 1. what the request itself needs. Optional rows come after, because they depend on whether the server waits
  for (const row of rows) {
    if (row.later || OPTIONAL_ROLES.has(row.role) || isHandOff(row)) continue
    let ids = find(split.direct, row)
    if (!ids) {
      ids = find(waitPool, row)
      if (ids) waited = true
    }
    // Why a stream can take a write: it keeps its messages, so it may itself be the record (durable_write checks its zones)
    if (!ids && row.role === 'db' && row.op === 'write') ids = find(split.direct, row, ['stream'])
    if (ids) put(row, ids)
    else miss(row, false)
  }
  for (const row of rows) {
    if (row.later || !OPTIONAL_ROLES.has(row.role)) continue
    const ids = find(split.direct, row) ?? (waited ? find(waitPool, row) : null)
    if (ids) put(row, ids)
    else miss(row, false)
  }

  // 2. the hand-off of later work
  for (const row of rows) {
    if (!isHandOff(row)) continue
    const ids = find(split.direct, row)
    if (ids) {
      put(row, ids)
      handedOn = true
    } else if (split.readers.length > 0) {
      // the work waits in a store that is looked at: saving it there is the hand-off, unless the request writes there already
      const writes = rows.some((r) => !r.later && r.role === 'db' && r.op === 'write')
      const stores = split.picked.filter((id) => byId.get(id).role === 'db')
      if (!writes && stores.length > 0) put(row, stores, { op: 'write' })
      else if (!writes) miss(row, false)
    }
    // with no reader at all the server does the work itself, so there is nothing to hand on
  }

  // Why: a database that keeps the record and searches it updates its own index in the write itself, so bringing "the index" up
  // to date is no second write there
  const written = new Set([...placed].filter(([r]) => r.role === 'db' && r.op === 'write').flatMap(([, p]) => p.ids))
  const indexedByWrite = (row, ids) => row.op === 'index' && ids.every((id) => written.has(id))

  // 3. the later work: by the readers, or else by the server before it answers
  const reading = split.readers.length > 0
  for (const row of rows) {
    if (!row.later) continue
    const takes = READER_ROLES.has(row.role)
    if (reading) {
      if (takes) put(row, split.readers, { later: true, reads: true })
      else {
        // Why the read queues only as a fallback: a row for "a queue" means the next queue the readers write to, if there is one
        const ids = find(split.behind, row) ?? find(split.read, row)
        if (!ids) miss(row, true)
        else if (!indexedByWrite(row, ids)) put(row, ids, { later: true })
      }
    } else {
      const ids = find(split.direct, row)
      // the server does the reader's share of the work itself
      if (!ids && takes) put(row, [serving], { op: 'handle' })
      else if (!ids) miss(row, true)
      else if (!indexedByWrite(row, ids)) put(row, ids)
    }
  }

  // Why a read for each piece of work when nothing pushes it to the reader: a worker that looks for new rows has to read them.
  // One read each is on the cautious side (rows can be taken in batches)
  if (reading && !split.queued) extras.push({ op: 'read', count: ONCE, bytes: null, note: 'look for work that is waiting', ids: split.picked, later: true, reads: false })

  // 4. a server that waits also pays for the message and for the reader that answers it
  if (waited) {
    const taken = [...placed.values()].filter((p) => p.reads)
    for (const p of taken) Object.assign(p, { later: false, reads: false })
    const extra = (op, ids) => extras.push({ op, count: ONCE, bytes: null, note: null, ids, later: false, reads: false })
    if (!handedOn) extra('write', kept.read)
    if (taken.length === 0) extra('handle', kept.readers)
    // Why a reading row stays: work still done after the answer is loaded only as a reader takes messages (engine/timeline.js),
    // so without one it would land nowhere. It counts the reader once more, on the cautious side
    if ([...placed.values()].some((p) => p.later)) extras.push({ op: 'handle', count: ONCE, bytes: null, note: null, ids: split.readers, later: true, reads: true })
  }

  const after = reading ? [...split.behind, ...split.read, ...split.readers] : []
  // Why: a server that waits for a reader's answer waits on the reader and on what the reader calls, and a reader that is a
  // server holds a place of its own for the same calls (engine/held.js)
  const answered = waited ? { readers: kept.readers, waits: [...kept.readers, ...kept.behind, ...kept.read] } : null
  return { placed, extras, answered, lacking, missing: [...lacking.values()].filter((m) => !OPTIONAL_ROLES.has(m.role)), split, now: waited ? [...split.direct, ...waitPool] : split.direct, after }
}

module.exports = { placeWork }
