// What every transformer shares (23-LLD-JUDGE-PLAN.md section 9, Transformer): building a new test from a visible one.
// Why pure: one visible test is transformed by many transformers, so none may change what it was given.
'use strict'

const { pythonSteps } = require('../tests/steps')

// Why GET and HEAD: they read and change nothing; every other method may write
const isRead = (step) => step.method === 'GET' || step.method === 'HEAD'
// Why one predicate: each transformer asks "is this a request?"
const isSend = (step) => step.type === 'send'

// The test's steps, each remembering its place in the source. Why `origin`: a check's step numbers and a failure's
// "step 3" must mean the reader's own test, not the longer transformed one.
const sourceSteps = (test) => test.steps.map((s, i) => ({ ...s, origin: i }))

// An inserted step (no origin). Why: it has no place in the source test
const faultStep = (fault, params) => ({ type: 'fault', fault, params, origin: null })
const waitStep = (ms) => ({ type: 'advance', ms, origin: null })

// A send that may now also answer one of `statuses`. `endRun`: a write answered that way has an unknown effect, so the
// steps after it cannot be judged (the run ends there, passing).
// Why the original answer stays allowed: a design that retries or has a second copy of the data may still answer right
function tolerate(step, statuses, endRun) {
  const own = step.expect ? [step.expect] : step.expectAny || []
  return { ...step, expect: null, expectAny: [...own, ...statuses.map((status) => ({ status }))], ...(endRun && !isRead(step) ? { endsRunOn: statuses } : {}) }
}

// The new test: the source's frame with other steps. Why `source`: a visible failure names the test it was made from
function withSteps(test, steps) {
  return { ...test, source: test.id, steps, python: pythonSteps(steps) }
}

module.exports = { isRead, isSend, sourceSteps, faultStep, waitStep, tolerate, withSteps }
