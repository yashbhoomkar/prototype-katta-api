// L-G07 (23-LLD-JUDGE-PLAN.md section 7.1): every queue delivers each message twice.
'use strict'

const { isRead, isSend, sourceSteps, faultStep, waitStep, withSteps } = require('./common')

module.exports = {
  id: 'duplicate_message',
  needs: Object.freeze({ kinds: Object.freeze(['queue']), what: 'queue' }),
  // Why writes only: messages come from writes; a read-only test sends none
  appliesTo: (test) => test.steps.some((s) => isSend(s) && !isRead(s)),
  // Why a wait after each write: the queue's consumers run only while the clock moves, so both copies of a message
  // are handled before the next request
  transform: (test, { settings }) => withSteps(test, [
    faultStep('deliver_twice'),
    ...sourceSteps(test).flatMap((s) => (isSend(s) && !isRead(s) ? [s, waitStep(settings.delivery_wait_ms)] : [s])),
  ]),
}
