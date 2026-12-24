// L-G12 (23-LLD-JUDGE-PLAN.md section 7.1): a server copy dies mid-test. Until the load balancer's health check
// notices, only the balancer's own errors; after that, every answer right.
'use strict'

const { isSend, sourceSteps, faultStep, waitStep, tolerate, absorbWaits, waitsBeforeRequests, withSteps } = require('./common')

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
    const now = withSteps(test, [...source.slice(0, at), die, ...source.slice(at).map((s) => (isSend(s) ? tolerate(s, settings.fault_statuses) : s))])
    // Why right after the first request: still before the second, and any clock move between the two can hold the wait
    const early = sends.length > 1 ? sends[0] + 1 : sends[0]
    const cutAt = (i) => [...source.slice(0, i), die, waitStep(recover * 1000), ...source.slice(i)]
    let cut = cutAt(early)
    // Why the death moves to right before the clock move when a request lies between (#216): that wait cannot be taken
    // back, and here nothing is sent between it and the move, so every age stays as the test says
    if (waitsBeforeRequests(cut).size) cut = cutAt(source.findIndex((s, i) => i >= early && s.type === 'advance'))
    const later = absorbWaits(cut)
    // Why the second run may be left out: there is no clock move to take the recovery time from
    return later ? [now, withSteps(test, later)] : [now]
  },
}
