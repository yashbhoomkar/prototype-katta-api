// L-G04 (23-LLD-JUDGE-PLAN.md section 7.1): every server restarts between the steps of each visible test.
'use strict'

const { sourceSteps, faultStep, withSteps } = require('./common')

module.exports = {
  id: 'restart',
  needs: Object.freeze({ kinds: require('../faults/restart').CODE_KINDS, what: 'server' }),
  // Why two steps at least: with one step there is nothing to remember between restarts
  appliesTo: (test) => test.steps.length > 1,
  // Why before every step but the first: "between the steps"
  transform: (test) => withSteps(test, sourceSteps(test).flatMap((s, i) => (i ? [faultStep('restart'), s] : [s]))),
}
