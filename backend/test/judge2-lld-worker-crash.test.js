// Why: a consumer that always raises got its record back at every 100 ms step, so a Run ran out of time and showed no
// error (item B of the solver reports, gmail-search and x-polls); and copies beyond the partitions cost the same way.
const test = require('node:test')
const assert = require('node:assert')
const { getPythonRuntime } = require('../judge2/lld/env/pyodideNode')
const { loadLatencyTable } = require('../judge2/lld/load/latencyTable')
const { runTest } = require('../judge2/lld/tests/run')

const latency = loadLatencyTable()
// A server that publishes and a stream worker, as small as a world can be
const parts = (copies) => [
  { name: 'api', kind: 'server', copies: 2, file: 'api.py' },
  { name: 'ev', kind: 'event-stream', partitions: 4, config: { topics: { votes: {} } } },
  { name: 'w', kind: 'worker', copies, file: 'w.py', source: { part: 'ev', topic: 'votes' } },
]
const files = (handler) => ({
  'api.py': 'from katta import APIRouter, stream\nrouter = APIRouter()\n\n@router.post("/v")\ndef v():\n    stream("votes").send(key="a", value="b").get()\n    return {}\n',
  'w.py': `def on_message(msg):\n    ${handler}\n`,
})
const frontdoor = { endpoints: [{ method: 'POST', path: '/v', called_by: ['u'] }], callers: { u: 'api' }, caller_names: { u: 'User' } }

test('a consumer that always raises is retried with a pause, not at every step', async () => {
  const runtime = await getPythonRuntime()
  const out = runtime.runTest({ seed: 1, files: files('raise ValueError("boom")'), parts: parts(2), latency, frontdoor, steps: [{ send: { method: 'POST', path: '/v' } }, { advance_ms: 600000 }, { send: { method: 'POST', path: '/v' } }] })
  assert.ok(out.ok, JSON.stringify(out.violations))
  // Why the crash: it is what the reader must be told when a later step misses the work
  assert.deepStrictEqual([out.crash.kind, out.crash.message, out.crash.file, out.crash.line], ['ValueError', 'boom', 'w.py', 2])
  // Why 100: ten minutes at one try in ten seconds is about 60; one in each step would be 6,000
  const probe = runtime.runInWorld({ seed: 1, files: files('raise ValueError("boom")'), parts: parts(2), latency, frontdoor, calls: [{ send: { method: 'POST', path: '/v' } }, { advance_ms: 600000 }] })
  assert.ok(probe.part_stats.w.failed < 100, String(probe.part_stats.w.failed))
})

test('copies beyond the partitions do not join the group', async () => {
  const runtime = await getPythonRuntime()
  const out = runtime.runInWorld({ seed: 1, files: files('pass'), parts: parts(1000), latency, frontdoor, calls: [{ send: { method: 'POST', path: '/v' } }, { advance_ms: 10000 }] })
  assert.ok(out.ok, JSON.stringify(out.violations))
  // Why at least 1: copies that join while the record is handled can be handed it again, as at work
  assert.ok(out.part_stats.w.processed >= 1)
  assert.ok(out.part_stats.w.polls <= 200, String(out.part_stats.w.polls))
})

test('a failed test says what the worker raised', async () => {
  const runtime = await getPythonRuntime()
  const setup = { seed: 1, files: files('raise ValueError("boom")'), parts: parts(1), latency, frontdoor }
  const row = { steps: [], python: [{ send: { method: 'POST', path: '/v' } }, { advance_ms: 1000 }], atOnceIndex: null, check: null }
  // Why a fake expectation: any failure of the test carries the crash, whatever found it
  row.steps = [{ type: 'send', method: 'POST', path: '/v', expect: { status: 201 }, captures: [] }, { type: 'advance', ms: 1000 }]
  const { failure } = runTest({ runtime, setup }, row)
  assert.match(failure.reason, /Your code raised first: ValueError: boom \(w\.py line 2\)/)
})

// Item Q: the HLD judge takes a million of a part; 2,412 workers accepted there did not build here
test('as many workers as the HLD judge takes build here', async () => {
  const runtime = await getPythonRuntime()
  const out = runtime.runInWorld({ seed: 1, files: files('pass'), parts: parts(1000000), latency, frontdoor, calls: [{ send: { method: 'POST', path: '/v' } }, { advance_ms: 10000 }] })
  assert.ok(out.ok, JSON.stringify(out.violations))
  // Why at least 1: copies that join while the record is handled can be handed it again, as at work
  assert.ok(out.part_stats.w.processed >= 1)
})
