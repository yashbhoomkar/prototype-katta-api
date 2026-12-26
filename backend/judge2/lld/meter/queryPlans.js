// Each query's plan at the problem's data size (23-LLD-JUDGE-PLAN.md section 6, L-G14; 21 section 13 row 63): which
// SQL statements and which document or key-value reads go through a whole table. Why from the plan and not the data:
// SQLite picks an index or a full read from the schema and the statement alone, so no large data is ever inserted.
'use strict'

// Why strings and comments first: their text looks like SQL and names no table
const NOT_CODE = /'(?:[^']|'')*'|--[^\n]*|\/\*[\s\S]*?\*\//g
const TOKEN = /"(?:[^"]|"")*"|\w+|\S/g
// Why these: the only words after which SQL names a table
const BEFORE_TABLE = new Set(['from', 'join', 'update', 'into'])
// Why: a word after a table name is its alias unless it starts the next part of the statement
const NOT_ALIAS = new Set(['where', 'join', 'on', 'set', 'order', 'group', 'limit', 'left', 'right', 'inner', 'outer', 'cross',
  'natural', 'full', 'using', 'values', 'select', 'default', 'returning', 'union', 'intersect', 'except', 'having', 'offset',
  'window', 'for', 'from', 'indexed', 'not'])

const bare = (token) => (token || '').replace(/^"|"$/g, '').toLowerCase()

// The token after the bracket that closes the one at `open`.
function pastBrackets(tokens, open) {
  let depth = 0
  for (let i = open; i < tokens.length; i++) {
    if (tokens[i] === '(') depth++
    else if (tokens[i] === ')' && --depth === 0) return i + 1
  }
  return tokens.length
}

// alias -> table, for every table a statement names with one. Why by tokens and not one pattern: a comma separates
// tables in a FROM list and columns everywhere else, and a list may hold a subquery between two tables.
function aliasesOf(sql) {
  const tokens = sql.replace(NOT_CODE, ' ').match(TOKEN) || []
  const aliases = new Map()
  tokens.forEach((word, at) => {
    if (!BEFORE_TABLE.has(word.toLowerCase())) return
    let i = at + 1
    for (;;) {
      let table = null
      // Why skipped whole: a subquery's own FROM is met by the outer loop
      if (tokens[i] === '(') i = pastBrackets(tokens, i)
      else {
        // Why the last part: `public.links` is the table links
        while (tokens[i + 1] === '.') i += 2
        table = bare(tokens[i++])
      }
      if (bare(tokens[i]) === 'as') i++
      const alias = tokens[i] && /^["\w]/.test(tokens[i]) && !NOT_ALIAS.has(tokens[i].toLowerCase()) ? bare(tokens[i++]) : null
      if (alias && table) aliases.set(alias, table)
      if (tokens[i] !== ',') break
      i++
    }
  })
  return aliases
}

// Why these two forms: "SCAN t" reads every row; "AUTOMATIC" means SQLite built a passing index by reading every row.
// Why a virtual table is left out: it is the list of `= ANY(%s)`, not a table of the design
const SCAN = /^SCAN (\S+)(?! VIRTUAL TABLE)(?![^\s])|^(?:SEARCH|BLOOM FILTER ON) (\S+) .*AUTOMATIC/

// Why exempt: a statement with a LIMIT and no condition, grouping or sort of its own stops after that many rows
const stopsEarly = (sql, plan) => /\blimit\b/i.test(sql) && !/\b(where|group by|count|sum|avg|min|max)\b/i.test(sql) && !plan.some((p) => p.startsWith('USE TEMP B-TREE'))

// The tables (lower case) a SQL plan reads in full.
function sqlScans(sql, plan) {
  const aliases = aliasesOf(sql)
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

// Hop detail -> the endpoints whose sample requests caused that call, before or after the answer. Why by the detail:
// a shared delivery's hop is copied per request and keeps it
function endpointsOf(samples) {
  const out = new Map()
  for (const [endpoint, list] of samples) {
    for (const sample of list) {
      for (const trace of [sample.trace, ...(sample.asRun || []), ...sample.after]) {
        for (const hop of trace.hops) {
          if (!out.has(hop.detail)) out.set(hop.detail, new Set())
          out.get(hop.detail).add(endpoint)
        }
      }
    }
  }
  return out
}

// Every distinct query of the traces, with the reader's file and line, the big tables it reads in full, and the
// endpoints that ran it (so a finding about one endpoint quotes only its own queries).
function queries(traces, rows, smallTableRows, samples = new Map()) {
  const ranBy = endpointsOf(samples)
  const out = new Map()
  for (const trace of traces) {
    for (const hop of trace.hops) {
      const query = queryOf(hop)
      if (!query) continue
      const at = hop.detail.meter && hop.detail.meter.at
      const key = JSON.stringify([hop.part, query.statement, at, query.plan])
      if (!out.has(key)) {
        const { scans, ...rest } = query
        const fullReads = scans.map((table) => ({ table, rows: rows.get(`${hop.part} ${table}`) || 0 })).filter((r) => r.rows > smallTableRows)
        out.set(key, { part: hop.part, ...rest, file: at ? at[0] : null, line: at ? at[1] : null, fullReads, request: trace.request_id, endpoints: [] })
      }
      const { endpoints } = out.get(key)
      for (const endpoint of ranBy.get(hop.detail) || []) if (!endpoints.includes(endpoint)) endpoints.push(endpoint)
    }
  }
  return [...out.values()]
}

module.exports = { queries, tableRows, sqlScans }
