// tests: the monitoring part and `monitoring(name)` (L16b): counts, logs, alarms a test reads, faults, wiring and the
// starting file.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { runWorld, monitoringPart, getPythonRuntime } = require('./judge2LldKit')
const { managedChecks } = require('./judge2LldManagedKit')

before(async () => { await getPythonRuntime() })

const RUN = { module: 'app', function: 'handle' }
const run = (body, calls, text) => runWorld({ code: `from katta import monitoring\nm = monitoring("mon")\ndef handle():\n${body.map((l) => `    ${l}`).join('\n')}\n`, parts: [monitoringPart('mon', text)], calls })
const ALARMS = 'alarms:\n  errors_high: {metric: errors, above: 2, period_seconds: 60}\n  slow: {metric: took, stat: average, above: 100}\n'

// Why: a test proves a design noticed a failure by reading the alarm
test('counts, logs and alarm states are read back', async () => {
  const out = await run(['m.increment("errors", 3, tags={"route": "/o"})', 'm.timing("took", 10)', 'm.log("boom", level="ERROR")', 'return [m.alarm_state("errors_high"), m.alarm_state("slow")]'], [RUN, { actions: [{ part: 'mon', action: 'snapshot' }] }, RUN], ALARMS)
  assert.equal(out.traces[0].error, null, out.traces[0].error?.message)
  assert.deepEqual(out.traces[0].response, ['ALARM', 'OK'])
  const snap = out.result.action_results.at(-1).result
  assert.deepEqual([snap.metrics.errors.sum, snap.logs, snap.alarms.errors_high], [3, ['ERROR boom'], 'ALARM'])
})

// Why: losing monitoring must not fail a request whose code guards the call
test('a guarded call survives the service being down', async () => {
  const out = await run(['try:', '    m.increment("errors")', 'except Exception:', '    pass', 'return "ok"'], [{ actions: [{ part: 'mon', action: 'kill' }] }, RUN], '')
  assert.deepEqual([out.traces[0].error, out.traces[0].response], [null, 'ok'])
})

managedChecks({ kind: 'monitoring', factory: 'monitoring', call: 'm.increment("x")', bad: 'alarms:\n  a: {metric: x}\n', badWord: /above or below/ })
