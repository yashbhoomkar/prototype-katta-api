'use strict'
// Why this file exists: the runner of 22 section 8: "takes a row, finds its kind, (parameters were checked at load), builds the
// scenario, runs the engine, runs the checks, returns a TestResult". Finding the kind and checking parameters happened in plan.js;
// this runs a plan against one drawing. It decides only two things itself: that a skipped test is a skip, and that a test which
// needs the engine is not run on a drawing whose shape already failed (a Design Error comes first, and the engine's numbers on a
// drawing with no path would only be noise). Everything else is the kind's.
const { runGenericRules } = require('../shape')
const { pass, fail, skip } = require('./outcome')
const { testResult } = require('../verdict/result')

// Why a function: a shape rule's findings become one outcome. Shape tests are always visible, so the messages are safe to show.
function shapeOutcome(findings) {
  if (findings.length === 0) return pass({ findings: [] })
  const text = findings.map((f) => f.message).join(' ')
  return fail(text, text, { findings })
}

// Why one function: shape rules run first and decide whether the later tests have a clean drawing to run on; the rest follow the plan order
function runPlan(plan, ctx) {
  const shape = runGenericRules(ctx.design, ctx.spec, ctx.derived)
  const byRule = new Map(shape.map((s) => [s.rule.id, s]))
  // Why only 'error' rules: the warning rule (H-Q5) never fails a design
  const shapeFailed = shape.some((s) => s.rule.severity === 'error' && s.findings.length > 0)
  const designErrors = []
  const tests = plan.map((entry) => {
    let outcome
    if (entry.skipped) outcome = skip(entry.skipped)
    else if (entry.rule) outcome = shapeOutcome(byRule.get(entry.rule.id).findings)
    else if (entry.kind.needsCleanShape && shapeFailed) outcome = skip('Not run: fix the Design Errors first.')
    else outcome = entry.kind.run(ctx, entry.params)
    const result = testResult(entry, outcome)
    // Why gathered here: "Design Error lists every failing rule" (21 section 6.1); a hidden rule gives its safe summary, never its findings
    if (outcome.status === 'fail' && entry.stage === 'shape') {
      const found = outcome.data?.findings
      if (entry.shown === 'visible' && found) for (const f of found) designErrors.push({ rule: entry.id, title: entry.title, ...f })
      else designErrors.push({ rule: entry.id, title: entry.title, message: result.summary })
    }
    return result
  })
  return { tests, designErrors, shape, shapeFailed }
}

module.exports = { runPlan }
