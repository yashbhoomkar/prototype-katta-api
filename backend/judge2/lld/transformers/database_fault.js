// L-G08 (23-LLD-JUDGE-PLAN.md section 7.1): the next call to a store fails. The answer is the right one or 503; a write
// confirmed is never lost (the later steps still expect it).
'use strict'

const { isSend, sourceSteps, faultStep, tolerate, withSteps } = require('./common')

module.exports = {
  id: 'database_fault',
  needs: Object.freeze({ kinds: require('../faults/fail_next').STORE_KINDS, what: 'store' }),
  appliesTo: (test) => test.steps.some(isSend),
  // One run per request, with the fault at that request only. Why not all at once: after a failed write the state is
  // unknown, so later requests of the same run could not be tried
  transform(test, { settings }) {
    const source = sourceSteps(test)
    return source.flatMap((s, i) => (!isSend(s) ? [] : [withSteps(test, [
      ...source.slice(0, i),
      faultStep('fail_next'),
      tolerate(s, settings.fault_statuses, true),
      // Why disarmed: a request that called no store must not leave the fault for the next one
      faultStep('fail_next', { on: false }),
      ...source.slice(i + 1),
    ])]))
  },
}
