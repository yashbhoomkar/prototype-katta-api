// What a SQL statement costs beyond "one call" (23-LLD-JUDGE-PLAN.md section 14.4): the rows it changes, the commit a
// transaction pays once, the reads that must go to the primary, and how long a transaction keeps a row locked. It writes
// these onto each hop's meter facts, for meter/costs.js to average per request.
// Why apart from the meter: it is the only step that must look at a trace's hops together, as one transaction.
'use strict'

const { MODELS } = require('../engine/models')

const SQL = 'sql-database'
// The prices of a database with no cloud service of its own (engine/models.js sqlPrices)
const { rowUnits: ROW_UNITS, primaryReadUnits: PRIMARY_READ_UNITS } = MODELS[SQL]

// Why strings and comments first: "for update" inside them locks nothing
const NOT_CODE = /'(?:[^']|'')*'|--[^\n]*|\/\*[\s\S]*?\*\//g
const FOR_UPDATE = /\bfor\s+update\b/i
// Why an upsert counts: it changes the row that is there, and holds it like an UPDATE
const UPSERT = /\bon\s+conflict\b[\s\S]*\bdo\s+update\b/i

const WRITES = new Set(['insert', 'update', 'delete'])
// Why only these two end it: a savepoint released or rolled back keeps the transaction, and its row stays held
const ENDS = new Set(['commit', 'rollback'])

// What one statement's hop is: { write, forUpdate, locks (it holds a row that was there before), rows }
function statementOf(hop) {
  const { kind, sql, rows } = hop.detail
  const code = sql.replace(NOT_CODE, ' ')
  const forUpdate = kind === 'select' && FOR_UPDATE.test(code)
  return {
    write: WRITES.has(kind),
    forUpdate,
    // Why not a plain insert: its row is new, so no request for a much-used key waits for it
    locks: forUpdate || kind === 'update' || kind === 'delete' || (kind === 'insert' && UPSERT.test(code)),
    rows,
  }
}

// One transaction that ended at `end`: how long its first locked row was held, and which reads went to the primary.
// `changer`: its COMMIT, when that changed rows that were there (mutations), which Spanner holds from the first read.
function close(open, end, changer = null) {
  // Why the whole transaction: its statements run on one connection, and one that writes or locks is on the primary
  const primary = Boolean(changer) || open.statements.some((s) => s.statement.write || s.statement.forUpdate)
  let first = null
  for (const { hop, statement } of open.statements) {
    const meter = hop.detail.meter
    // Why 0 and not left out: the engine takes a row's hold from these, and one transaction holds its row once
    Object.assign(meter, { holds: 0, heldMs: 0, primary })
    // Why rows: a statement that found nothing locked nothing (a conditional UPDATE that lost)
    if (!first && statement.locks && statement.rows > 0) first = hop
  }
  // Why to the end of the COMMIT: every call to another part and every sleep in between keeps the row locked
  if (!first && changer) first = open.statements.length ? open.statements[0].hop : null
  if (first) Object.assign(first.detail.meter, { holds: 1, heldMs: end - first.start_ms })
}

// The extra units of one statement that changes rows. Why at least one row: a write that changed nothing was still sent.
function writeUnits(rows, inTransaction, rowUnits) {
  const changed = Math.max(1, rows || 0)
  // Why no 1 for the first row in a transaction: that 1 is the commit, which the COMMIT pays once for all of them
  return inTransaction ? changed * rowUnits : 1 + (changed - 1) * rowUnits
}

// Writes units, holds, heldMs and primary onto the meter facts of every SQL hop. Why in place: a queue reader's hop is
// billed to several requests as copies that share these facts (meter.js billed).
// `prices`: part -> its service's model (rowUnits, primaryReadUnits); a part not in it has the kind's
function priceSql(traces, kinds, prices = {}) {
  const priceOf = (part) => prices[part] || MODELS[SQL]
  for (const trace of traces) {
    // Why by part: a request has one transaction on each database
    const open = new Map()
    for (const hop of trace.hops) {
      const detail = hop.detail
      if (kinds[hop.part] !== SQL || !detail || !detail.meter) continue
      if (detail.kind === 'begin') open.set(hop.part, { statements: [] })
      else if (ENDS.has(detail.kind)) {
        // Why: a Spanner commit carries its own writes (mutations); the rows count on it, after the one flush it pays
        if (detail.mutated) detail.meter.units = 1 + detail.mutated * priceOf(hop.part).rowUnits
        if (open.has(hop.part)) close(open.get(hop.part), hop.end_ms, detail.mutated && detail.updates ? hop : null)
        open.delete(hop.part)
      } else if (typeof detail.sql === 'string') {
        const statement = statementOf(hop)
        const { rowUnits, primaryReadUnits } = priceOf(hop.part)
        if (statement.write) detail.meter.units = writeUnits(statement.rows, Boolean(detail.tx), rowUnits)
        // Why alone too: FOR UPDATE can only run on the primary, inside a transaction or not
        // Why not where writes are unlimited: it would then be counted against no limit at all
        if (statement.forUpdate && primaryReadUnits !== null) Object.assign(detail.meter, { forUpdate: true, units: primaryReadUnits })
        // Why opened here too: Spanner sends no BEGIN; its transaction begins with its first statement
        if (detail.tx && !open.has(hop.part)) open.set(hop.part, { statements: [] })
        if (detail.tx) open.get(hop.part).statements.push({ hop, statement })
      }
    }
  }
  // Why after every trace: whether a read needs the primary is known only when its transaction has ended
  for (const hop of traces.flatMap((t) => t.hops)) {
    const meter = hop.detail && hop.detail.meter
    if (!meter || !meter.primary || WRITES.has(hop.detail.kind)) continue
    const { primaryReadUnits } = priceOf(hop.part)
    // Why no longer marked: its row is then a plain read, in the read pool (sqlOperation)
    if (primaryReadUnits === null) meter.primary = false
    else meter.units = primaryReadUnits
  }
}

// The name of a SQL hop's row, or null for its own operation. Why names of their own: the engine picks the pool and the
// time by name, and a statement in a transaction waits for no commit of its own.
function sqlOperation(hop) {
  const meter = hop.detail && hop.detail.meter
  if (!meter) return null
  // Why a name of its own: a commit with nothing to flush takes a read's time and no write capacity
  if (hop.detail.read_only) return `${hop.operation} read only`
  const own = meter.forUpdate ? `${hop.operation} FOR UPDATE` : hop.operation
  // Why only on the primary: a transaction that only reads can be served by a replica, as before
  const inside = hop.detail.tx && (meter.primary || WRITES.has(hop.detail.kind))
  return inside ? `${own} in transaction` : meter.forUpdate ? own : null
}

module.exports = { priceSql, sqlOperation, ROW_UNITS, PRIMARY_READ_UNITS }
