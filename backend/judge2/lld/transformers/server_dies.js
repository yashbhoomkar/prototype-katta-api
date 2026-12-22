// L-G12 (23-LLD-JUDGE-PLAN.md section 7.1): a server copy dies mid-test. Until the load balancer's health check
// notices, only the balancer's own errors; after that, every answer right.
'use strict'

const { isSend, sourceSteps, faultStep, waitStep, tolerate, withSteps } = require('./common')

module.exports = {
  id: 'server_dies',
  needs: Object.freeze({ kinds: Object.freeze(['server']), what: 'server' }),
  appliesTo: (test) => test.steps.some(isSend),
  // Two runs per test: requests right after the death, and requests after the recovery time.
  // Why two: waiting first would never see the requests that reach the dead copy, and not waiting never proves recovery
  transform(test, { settings, problem }) {
    const source = sourceSteps(test)
    const sends = source.flatMap((s, i) => (isSend(s) ? [i] : []))
    // Why before the second request: "mid-test", after the copy that answered first has something to lose
    const at = sends.length > 1 ? sends[1] : sends[0]
    const recover = (problem.targets && problem.targets.recover_within_s) || settings.recover_s
    const die = faultStep('kill', { kinds: ['server'], copy: settings.copy })
    const before = source.slice(0, at)
    const after = source.slice(at)
    return [
      withSteps(test, [...before, die, ...after.map((s) => (isSend(s) ? tolerate(s, settings.fault_statuses, true) : s))]),
      withSteps(test, [...before, die, waitStep(recover * 1000), ...after]),
    ]
  },
}
