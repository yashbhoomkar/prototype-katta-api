// TestKind `query_plan` (L-G14, 23-LLD-JUDGE-PLAN.md sections 6 and 7.1): no query of the sample workload may read a big
// table in full, at the problem's data size. The failure names the reader's file and line.
const { measureOnce } = require('../../meter/meter')
const { buildWorkload } = require('../../meter/workload')
const { unmeasured } = require('../retest')
const { shortSql } = require('../../engine/explain')

// "428500000" -> "about 429 million". Why rounded: the size is the problem's estimate, and the reader needs its scale
function about(rows) {
  if (rows >= 1e6) return `about ${Math.round(rows / 1e6)} million rows`
  return `about ${rows.toLocaleString('en-US')} rows`
}

// Why the statement itself: a line of code is often one `execute` shared by several statements
// Why SQL only: a document or key-value read is named by its call, not by a statement
const ran = (statement) => (/^\s*(select|insert|update|delete|with)\b/i.test(statement) ? ` It ran: ${shortSql(statement)}` : '')

// Why short, with the fix: the reader must know which line, why it hurts and what to do
function reason(query) {
  const { table, rows } = query.fullReads[0]
  const where = query.file ? `the query on line ${query.line} of ${query.file}` : 'a query'
  const fix = query.column ? `Add an index on ${query.column}.` : 'Use a condition an index can answer, or a limit.'
  return `${query.part}: ${where} reads all of ${table} (${about(rows)}). ${fix}${ran(query.statement)}`
}

module.exports = {
  id: 'query_plan',
  paramsSchema: { type: 'object' },
  // Why the workload in the row: it is made from the problem once, when the suite loads, and the row carries all the
  // test needs, so the runner never changes
  generate({ problem, lld, settings }) {
    const none = 'lld.yaml has no sample workload'
    const workload = lld && lld.sample_workload && lld.sample_workload.endpoints ? buildWorkload(problem, lld) : null
    const runs = workload ? [{ workload, smallTableRows: settings.small_table_rows, endpoints: workload.endpoints.map((e) => e.name) }] : []
    return [{ visibility: 'visible', runs, none }]
  },
  run(ctx, test) {
    const [{ workload, smallTableRows }] = test.runs
    const out = measureOnce(ctx, workload, { smallTableRows })
    const broken = unmeasured(out)
    if (broken) return broken
    const bad = out.costs.queries.find((q) => q.fullReads.length)
    if (!bad) return { failure: null, traces: [] }
    // Why the request's trace beside the line: it shows the path on which the query ran
    return { failure: { where: '', reason: reason(bad) }, traces: out.traces.filter((t) => t.request_id === bad.request).slice(0, 1) }
  },
}
