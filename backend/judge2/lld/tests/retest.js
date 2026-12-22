// What every design re-test kind (L-G15, tests/kinds/) shares: its row, made from the problem once, and the engine's
// inputs, made from one design once. Why apart from the kinds: the sample is measured once per design and reused by
// every sub-test (23 section 6), and a new sub-test then needs only its own checks.
'use strict'

const { measureOnce } = require('../meter/meter')
const { buildWorkload } = require('../meter/workload')
const { settingsFor } = require('../load/genericTests')
const { engineDesign } = require('../engine/design')
const { goalsOf } = require('../engine/goals')

// The generate() of a re-test kind. `needs`: the part kinds without which the row is skipped.
function generate({ problem, lld, settings, shown }, needs) {
  const none = 'lld.yaml has no sample workload'
  const workload = lld && lld.sample_workload && lld.sample_workload.endpoints ? buildWorkload(problem, lld) : null
  const runs = workload
    ? [{ workload, goals: goalsOf(problem, workload), params: settings, smallTableRows: settingsFor(lld, 'L-G14').small_table_rows, endpoints: workload.endpoints.map((e) => e.name) }]
    : []
  return [{ visibility: shown, runs, none, ...(needs ? { needs } : {}) }]
}

// Why per test run: every sub-test reads the same parts and their settings
const designs = new WeakMap()

// { design, costs, goals, params } for the checks, or { skip } when the design cannot be measured.
function inputs(ctx, test) {
  const [{ workload, goals, params, smallTableRows }] = test.runs
  const out = measureOnce(ctx, workload, { smallTableRows })
  if (!out.ok) return { skip: `the sample requests could not run: ${out.reason}` }
  // Why skipped: the engine has no time or load for a full read, and L-G14 already fails the design and names the line
  if (out.costs.queries.some((q) => q.fullReads.length)) return { skip: 'a query reads a whole table, so its load cannot be judged; fix it first' }
  // Why: the cost of a request that crashes says nothing about the request that works
  if (out.costs.endpoints.some((e) => e.failed)) return { skip: 'some sample requests fail, so their cost cannot be measured' }
  if (!designs.has(ctx)) designs.set(ctx, engineDesign(ctx.setup.parts))
  return { design: designs.get(ctx), costs: out.costs, goals, params }
}

// The run() of a re-test kind. `check` gets the inputs and gives null (passed), a reason, or { skip }.
const run = (check) => (ctx, test) => {
  const given = inputs(ctx, test)
  if (given.skip) return given
  const found = check(given)
  if (found && found.skip) return found
  // Why no step and no trace: the finding is of the whole design under load, not of one request
  return { failure: found ? { where: '', reason: found } : null, traces: [] }
}

module.exports = { generate, run, inputs }
