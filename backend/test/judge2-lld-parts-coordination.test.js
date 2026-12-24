// tests: the coordination service part and `coordination(name)` (L16b): versions, compare-and-set, leases on the
// simulated clock, lock and election, watch by revision, the majority rule, wiring and the starting file.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { runWorld, coordinationPart, getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')
const { buildDesign } = require('../judge2/lld/build/build')
const { checkWiring } = require('../judge2/lld/wiring/wiring')
const { drawingNotes } = require('../judge2/lld/notes')
const { engineDesign } = require('../judge2/lld/engine/design')
const { stateAt, scenario } = require('../judge2/lld/engine/state')

before(async () => { await getPythonRuntime() })

const RUN = { module: 'app', function: 'handle' }
const code = (body) => `from katta import coordination, ConnectionTimeoutError, ConnectionFailedError, InvalidArgumentError, WatchTimedOut\nc = coordination("zk")\ndef handle():\n${body.map((l) => `    ${l}`).join('\n')}\n`
const run = (body, calls = [RUN], members = 3) => runWorld({ code: code(body), parts: [coordinationPart('zk', members)], calls })
const act = (action, args = {}) => ({ actions: [{ part: 'zk', action, args }] })
const ok = (out) => assert.equal(out.trace.error, null, out.trace.error?.message)

// Why: versions and compare-and-set are what designs use to update safely
test('versions, compare-and-set and a transaction', async () => {
  const out = await run(['c.put("a", "1")', 'c.put("a", "2")', 'v, m = c.get("a")',
    'r = [v.decode(), m.version, m.mod_revision - m.create_revision, c.get("no") == (None, None)]',
    'r += [c.replace("a", "1", "3"), c.replace("a", "2", "3"), c.put_if_not_exists("a", "x"), c.delete("a"), c.delete("a")]', 'return r'])
  ok(out)
  assert.deepEqual(out.trace.response, ['2', 2, 1, true, false, true, false, true, false])
})

// Why: a lock and a leader must come free by themselves when their holder stops refreshing
test('a lease, a lock and an election run out on the simulated clock', async () => {
  const body = ['l = c.lease(10)', 'c.put("w", "up", lease=l)', 'a, b = c.lock("job", ttl=10), c.lock("job", ttl=10)',
    'e = c.election("lead", ttl=10)', 'f = c.election("lead", ttl=10)',
    'return [a.acquire(timeout=0), b.acquire(timeout=0), e.campaign("e"), f.campaign("f"), f.leader().decode()]']
  const look = { module: 'app', function: 'look' }
  const src = `${code(body)}def look():\n    return [c.get("w")[0] is not None, c.get("/locks/job")[0] is not None, c.election("lead").leader() is not None]\n`
  const out = await runWorld({ code: src, parts: [coordinationPart('zk')], calls: [RUN, { ...look, advance_ms: 9000 }, { ...look, advance_ms: 2000 }] })
  assert.deepEqual(out.traces.map((t) => t.response), [[true, false, true, false, 'e'], [true, true, true], [false, false, false]])
  const waited = await run(['a, b = c.lock("job", ttl=5), c.lock("job")', 'a.acquire()', 'return [b.acquire(timeout=10), a.release(), b.release()]'])
  ok(waited)
  assert.deepEqual(waited.trace.response, [true, false, true])
})

// Why: a poll by revision is the simulated form of a watch
test('watch_once by revision, and a timeout', async () => {
  const out = await run(['rev = c.put("cfg/a", "1").header.revision', 'c.delete("cfg/a")', 'e = c.watch_prefix_once("cfg/", start_revision=rev + 1)',
    'try:', '    c.watch_once("cfg/a", timeout=1)', 'except WatchTimedOut:', '    return [type(e).__name__, e.key.decode()]'])
  ok(out)
  assert.deepEqual(out.trace.response, ['DeleteEvent', 'cfg/a'])
})

// Why: the majority rule is the point of this part: one of three lost is fine, two are not
test('losing members: a majority works, a minority refuses, losing the leader waits an election', async () => {
  const out = await run(['c.put("k", "v")', 'return c.get("k")[0].decode()'], [RUN, act('kill', { copy: 2 }), RUN, act('kill', { copy: 1 }), RUN, act('restart', { copy: 1 }), RUN])
  assert.deepEqual(out.traces.map((t) => t.error?.kind ?? t.response), ['v', 'v', 'ConnectionTimeoutError', 'v'])
  const lat = loadLatencyTable()['coordination-service']
  const led = await run(['c.put("k", "v")', 'return 1'], [act('kill', { copy: 1 }), RUN])
  const [hop] = led.traces[0].hops
  assert.ok(hop.end_ms - hop.start_ms >= lat.failover_ms, `${hop.end_ms - hop.start_ms}`)
  const five = await run(['return c.put("k", "v") and 1'], [act('kill', { copy: 1 }), act('kill', { copy: 2 }), RUN, act('kill', { copy: 3 }), RUN], 5)
  assert.deepEqual(five.traces.map((t) => t.error?.kind ?? t.response), [1, 'ConnectionTimeoutError'])
  const gone = await run(['c.put("k", "v")'], [act('kill'), RUN])
  assert.equal(gone.traces[0].error.kind, 'ConnectionFailedError')
})

// Why: the engine's half of the same rule, which the load and failure tests read
test('the engine counts the cluster as down without a majority', () => {
  const design = engineDesign([{ name: 'zk', kind: 'coordination-service', sizes: { nodes: 3 } }])
  for (const [lost, up] of [[1, true], [2, false]]) {
    const s = scenario(design)
    s.lose('zk', lost, 0)
    const [group] = stateAt(design, s.events, 100).parts.get('zk').groups
    assert.equal(group.primary && group.units > 1.5, up, `lost ${lost}`)
  }
})

// Why: a count the service cannot have must be said, and the starting file must build
test('wiring, a wrong member count, a setting and the starting file', async () => {
  const runtime = await getPythonRuntime()
  const PROBLEM = { endpoints: [{ method: 'POST', path: '/o', called_by: ['c'], response: { status: 200, body: { type: 'object', fields: {} } } }], callers: [{ id: 'c', name: 'C' }] }
  const server = 'from katta import APIRouter, coordination\nrouter = APIRouter()\nc = coordination("zk")\n\n@router.post("/o")\ndef o():\n    return {}\n'
  const build = (arrows, nodes = 3, text = '') => buildDesign({ canvas: { parts: [{ id: 'client_1', kind: 'client', caller: 'c' }, { id: 'a', kind: 'server', file: 'a.py' }, { id: 'zk', kind: 'coordination-service', file: 'zk.yaml', sizes: { nodes } }], arrows }, files: { 'a.py': server, 'zk.yaml': text }, problem: PROBLEM, runtime, latency: loadLatencyTable(), seed: 1 })
  assert.match(checkWiring(await build([{ from: 'client_1', to: 'a' }])).errors[0].message, /needs an arrow from a to zk/)
  assert.deepEqual(checkWiring(await build([{ from: 'client_1', to: 'a' }, { from: 'a', to: 'zk' }])).errors, [])
  assert.match((await build([], 4)).errors[0].message, /3 or 5 members/)
  assert.match((await build([], 3, 'quorum: 1\n')).errors[0].message, /quorum/)
  const { lines } = drawingNotes({ parts: [{ stem: 'zk', block: 'coordination-service', name: 'zk' }], arrows: [], endpoints: [] }).of('zk')
  const out = await run(['return 1'], [RUN])
  assert.ok(lines.length > 0 && out.result.ok, JSON.stringify(out.result.violations))
})
