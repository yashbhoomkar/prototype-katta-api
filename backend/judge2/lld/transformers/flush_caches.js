// L-G05 (23-LLD-JUDGE-PLAN.md section 7.1): the caches are emptied before each read step of each visible test.
'use strict'

const { isRead, isSend, sourceSteps, faultStep, withSteps } = require('./common')

module.exports = {
  id: 'flush_caches',
  needs: Object.freeze({ kinds: Object.freeze(['cache']), what: 'cache' }),
  // Why a read after another step: emptying a cache nothing was put into proves nothing
  appliesTo: (test) => test.steps.some((s, i) => i > 0 && isSend(s) && isRead(s)),
  // Why before reads only: the plan's words; a write's own cache calls must stay as the reader wrote them
  transform: (test) => withSteps(test, sourceSteps(test).flatMap((s) => (isSend(s) && isRead(s) ? [faultStep('flush', { kinds: ['cache'] }), s] : [s]))),
}
