// L-G09 (23-LLD-JUDGE-PLAN.md section 7.1): the cache cannot be reached; every answer is still right, from the store.
'use strict'

const { sourceSteps, faultStep, withSteps } = require('./common')

module.exports = {
  id: 'cache_down',
  needs: Object.freeze({ kinds: Object.freeze(['cache']), what: 'cache' }),
  appliesTo: () => true,
  // Why from the first step and with no change to the expectations: "answers are still right"
  transform: (test) => withSteps(test, [faultStep('kill', { kinds: ['cache'] }), ...sourceSteps(test)]),
}
