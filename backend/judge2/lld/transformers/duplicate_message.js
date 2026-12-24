// L-G07 (23-LLD-JUDGE-PLAN.md section 7.1): every queue and stream delivers each message twice.
'use strict'

const { isRead, isSend, sourceSteps, faultStep, waitStep, absorbWaits, waitsBeforeRequests, withSteps } = require('./common')

module.exports = {
  id: 'duplicate_message',
  // Why streams too: a consumer that stops before its commit is handed the same records again
  needs: Object.freeze({ kinds: Object.freeze(['queue', 'event-stream']), what: 'queue or stream' }),
  // Why writes only: messages come from writes; a read-only test sends none
  appliesTo: (test) => test.steps.some((s) => isSend(s) && !isRead(s)),
  // Why a wait after each write: the queue's consumers run only while the clock moves, so both copies of a message
  // are handled before the next request
  transform(test, { settings }) {
    const waited = [
      faultStep('deliver_twice'),
      ...sourceSteps(test).flatMap((s) => (isSend(s) && !isRead(s) ? [s, waitStep(settings.delivery_wait_ms)] : [s])),
    ]
    // Why some waits are left out (#216): one that cannot be taken back; the test's own clock move delivers both copies
    const left = waitsBeforeRequests(waited)
    const steps = absorbWaits(waited.filter((s, i) => !left.has(i)))
    // Why not applied rather than applied anyway: a later request would come later than the test says it does
    return steps ? withSteps(test, steps) : { skip: 'the wait for the second delivery would move a later request past its time' }
  },
}
