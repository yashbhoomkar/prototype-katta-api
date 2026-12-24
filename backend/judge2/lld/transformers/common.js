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

// A send that may now also answer one of `statuses`. Why `tolerated`: the test's own check must not judge a run in which
// such an answer was given (tests/run.js). Why `endsRunOn` for a write (its effect is unknown) and for a step that
// captures (the value was never made): the steps after it cannot be judged, so the run ends there, passing.
// Why the original answer stays allowed: a design that retries or has a second copy of the data may still answer right
function tolerate(step, statuses) {
  const own = step.expect ? [step.expect] : step.expectAny || []
  const ends = !isRead(step) || step.captures.length > 0
  return { ...step, expect: null, expectAny: [...own, ...statuses.map((status) => ({ status }))], tolerated: statuses, ...(ends ? { endsRunOn: statuses } : {}) }
}

// The steps with every inserted wait taken back from the next clock move of the test, or null when it cannot be.
// Why: the wait would otherwise push later requests past an expiry, and a correct design would fail.
// Why null when there is no clock move (or a shorter one) left, in a test that moves the clock: a later expectation may
// depend on the time. A test that never moves the clock does not depend on it, so a wait there changes nothing
// (Claude's choice, owner to confirm; a problem where that is not so skips the test in lld.yaml).
function absorbWaits(steps) {
  const timed = steps.some((s) => s.type === 'advance' && s.origin !== null)
  const sendsAfter = (i) => steps.slice(i + 1).some(isSend)
  const out = []
  let owed = 0
  let since = 0
  for (const [i, s] of steps.entries()) {
    if (s.type !== 'advance') out.push(s)
    else if (s.origin === null) {
      if (!owed) since = i
      owed += s.ms
      out.push(s)
    } else {
      if (s.ms < owed && sendsAfter(since)) return null
      out.push({ ...s, ms: Math.max(0, s.ms - owed) })
      owed = Math.max(0, owed - s.ms)
    }
  }
  return owed && timed && sendsAfter(since) ? null : out
}

// The inserted waits (their places) that have a request between them and the test's next clock move (#216). Why they may
// not be taken back from that move: what such a request makes may have a time limit that starts after the wait, so the
// shorter move would leave it younger than the test expects, and a correct design would fail
function waitsBeforeRequests(steps) {
  const found = new Set()
  let waits = []
  let sent = []
  for (const [i, s] of steps.entries()) {
    if (isSend(s)) sent = waits.slice()
    else if (s.type !== 'advance') continue
    else if (s.origin === null) waits.push(i)
    else {
      // Why only with a request after the move: with none, nothing can see how old anything is
      if (steps.slice(i + 1).some(isSend)) for (const w of sent) found.add(w)
      waits = []
      sent = []
    }
  }
  return found
}

// The new test: the source's frame with other steps. Why `source`: a visible failure names the test it was made from
function withSteps(test, steps) {
  return { ...test, source: test.id, steps, python: pythonSteps(steps) }
}

module.exports = { isRead, isSend, sourceSteps, faultStep, waitStep, tolerate, absorbWaits, waitsBeforeRequests, withSteps }
