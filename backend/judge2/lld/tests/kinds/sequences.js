// What the two generated kinds judged by the behaviour model share (probes.js, fault_sweep.js): the written tests
// without their expectations, as request sequences any new request can be put into.
// Why: with model.py as the judge of every answer, a generic test may send what no author wrote down.
'use strict'

// Why GET and HEAD: they read and change nothing
const isRead = (s) => s.method === 'GET' || s.method === 'HEAD'

// One send without its expectations. Why skipUnbound: a request whose value was never made is left out, not a failure
const bare = (s) => ({ type: 'send', method: s.method, path: s.path, ...(s.body !== undefined ? { body: s.body } : {}), ...(s.query !== undefined ? { query: s.query } : {}), endpoint: s.endpoint, captures: s.captures || [], expect: null, expectAny: null, skipUnbound: true })

// The written tests as scenarios. Why tests with a fault or a client step are left out: the model knows nothing of them.
// Why an at_once is flattened: its requests one after the other are one of the orders the model allows
function scenariosOf(tests) {
  return tests.filter((t) => !t.skip && t.steps.every((s) => s.type !== 'fault' && s.type !== 'client'))
    .map((t) => t.steps.flatMap((s) => (s.type === 'advance' ? [{ type: 'advance', ms: s.ms }] : s.type === 'at_once' ? s.sends.map(bare) : [bare(s)])))
}

module.exports = { isRead, bare, scenariosOf }
