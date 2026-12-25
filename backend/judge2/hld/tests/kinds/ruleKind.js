'use strict'
// Test kinds for the requirement rules (`durable_write`, `atomic_write`, `fanout_within`, `durable_async`). Why an adapter: a
// problem-specific test row names a kind (`kind: durable_write`), and the rule itself is a shape rule (a fact about the drawing,
// no engine). This turns a rule into a test kind, so the registry has one lookup and the runner treats a rule row like any other.
const { pass, fail, skip, NO_ZONES } = require('../outcome')
const { servingWithCalls, endpointsFor } = require('../../shape/graph')

// Why an adapter: the four requirement rules are shape-layer rules but are written as problem rows, so one wrapper turns a rule into a test kind instead of four copies of the same glue
function ruleKind(rule) {
  return {
    id: rule.id,
    defaultStage: undefined,
    defaultOnFail: rule.defaultOnFail,
    // Why false: a rule reads the drawing's paths and nothing else, so it can be answered for a drawing that fails the shape rules
    needsCleanShape: false,
    paramsSchema: {
      endpoint: { type: 'endpoint' },
      seconds: { type: 'number', exclusiveMin: 0 },
      // Why only true: the rule must hold, there is no test that wants it to fail
      rule_holds: { type: 'boolean', default: true },
    },
    validate(p) {
      return p.rule_holds === true ? [] : [{ where: 'params.rule_holds', message: 'a rule test can only expect the rule to hold (true)' }]
    },
    run(ctx, p) {
      // Why a skip: with nothing serving the endpoint the rule has nothing to look at, and saying "passed" would be false; H-G02 reports it
      const served = endpointsFor(ctx.spec, p).some((ep) => servingWithCalls(ctx.design, ctx.paths, ep.key).length > 0)
      if (!served) return skip('Nothing serves this endpoint yet, so the rule cannot be checked.')
      // Why the engine is handed on: one rule works out a delivery time from the p99s at the peak; the context computes them once
      const findings = rule.check(ctx.design, ctx.spec, { ...ctx.derived, steady: () => ctx.steady({ multiplier: 1 }) }, p)
      // Why only a pass turns into a skip: a write kept nowhere is still a failure without zones
      if (findings.length === 0 && rule.aboutZones && !ctx.design.parts.some((part) => part.zone)) return skip(NO_ZONES)
      if (findings.length === 0) return pass({ findings: [] })
      return fail(findings.map((f) => f.endpoint ?? f.part ?? rule.id).filter((v, i, a) => a.indexOf(v) === i).join(', ') + ' does not meet the rule', findings.map((f) => f.message).join(' '), { findings })
    },
  }
}

module.exports = { ruleKind }
