// Each query's plan at the problem's data size (23-LLD-JUDGE-PLAN.md section 6, L-G14; 21 section 13 row 63): which
// SQL statements and which document or key-value reads go through a whole table. Why from the plan and not the data:
// SQLite picks an index or a full read from the schema and the statement alone, so no large data is ever inserted.
'use strict'

// Why: SQL names a table by its name or by an alias ("FROM links AS l"), and the plan prints whichever the query used
const TABLE_REF = /(?:\bfrom\b|\bjoin\b|\bupdate\b|\binto\b|,)\s*"?(\w+)"?(?:\s+(?:as\s+)?(?!(?:where|join|on|set|order|group|limit|left|right|inner|cross|natural|full|using|values|returning|union|having|offset)\b)"?(\w+)"?)?/gi
// Why these two forms: "SCAN t" reads every row; "AUTOMATIC" means SQLite built a passing index by reading every row
const SCAN = /^SCAN (\S+)|^(?:SEARCH|BLOOM FILTER ON) (\S+) .*AUTOMATIC/

// Why exempt: a statement with a LIMIT and no condition, grouping or sort of its own stops after that many rows
const stopsEarly = (sql, plan) => /\blimit\b/i.test(sql) && !/\b(where|group by|count|sum|avg|min|max)\b/i.test(sql) && !plan.some((p) => p.startsWith('USE TEMP B-TREE'))

// The tables (lower case) a SQL plan reads in full.
function sqlScans(sql, plan) {
  const aliases = new Map()
  for (const m of sql.matchAll(TABLE_REF)) if (m[2]) aliases.set(m[2].toLowerCase(), m[1].toLowerCase())
  if (stopsEarly(sql, plan)) return []
  return [...new Set(plan.map((p) => SCAN.exec(p)).filter(Boolean).map((m) => (m[1] || m[2]).toLowerCase()).map((name) => aliases.get(name) || name))]
}

// The first column the statement filters on, for the advice; null when the condition is not a plain comparison.
const filterColumn = (sql) => (/\bwhere\s+(?:"?\w+"?\.)?"?(\w+)"?\s*(?:=|<|>|\bin\b)/i.exec(sql) || [])[1] || null

// One hop -> the query it made { statement, plan, scans (tables read in full), column }, or null.
// Why three shapes: SQL, document and key-value stores each say in their own way how they found the rows.
function queryOf(hop) {
  const d = hop.detail || {}
  if (typeof d.sql === 'string') {
    const plan = (d.plan || []).map((p) => p.detail)
    return { statement: d.sql, plan, scans: sqlScans(d.sql, plan), column: filterColumn(d.sql) }
  }
  if (typeof d.collection === 'string' && typeof d.plan === 'string') {
    const scans = d.plan === 'COLLSCAN' && !d.bounded ? [d.collection.toLowerCase()] : []
    return { statement: `${hop.operation} ${d.collection}`, plan: [d.plan], scans, column: (d.fields || [])[0] || null }
  }
  if (hop.operation === 'scan' && typeof d.table === 'string') {
    return { statement: `scan ${d.table}`, plan: ['SCAN'], scans: d.bounded ? [] : [d.table.toLowerCase()], column: null }
  }
  return null
}

// The size each table has at the problem's data size, from two counts of the sample: one that grew holds records or
// traffic and is as big as the problem's data; one that did not stays as it is (a settings or a counter table).
// { part: { table: rows } } x 2 -> Map "part table" -> rows.
function tableRows(before, after, records) {
  const out = new Map()
  for (const [part, tables] of Object.entries(after)) {
    for (const [table, rows] of Object.entries(tables)) {
      const grew = rows > ((before[part] || {})[table] || 0)
      out.set(`${part} ${table.toLowerCase()}`, grew ? records : rows)
    }
  }
  return out
}

// Every distinct query of the traces, with the reader's file and line and the big tables it reads in full.
function queries(traces, rows, smallTableRows) {
  const out = new Map()
  for (const trace of traces) {
    for (const hop of trace.hops) {
      const query = queryOf(hop)
      if (!query) continue
      const at = hop.detail.meter && hop.detail.meter.at
      const key = JSON.stringify([hop.part, query.statement, at, query.plan])
      if (out.has(key)) continue
      const { scans, ...rest } = query
      const fullReads = scans.map((table) => ({ table, rows: rows.get(`${hop.part} ${table}`) || 0 })).filter((r) => r.rows > smallTableRows)
      out.set(key, { part: hop.part, ...rest, file: at ? at[0] : null, line: at ? at[1] : null, fullReads, request: trace.request_id })
    }
  }
  return [...out.values()]
}

module.exports = { queries, tableRows, sqlScans }
