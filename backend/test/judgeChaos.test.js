// tests: the chaos tests of JUDGE.md 8.10: the timeline simulator, the verdict and message of a chaos test, the judge file's fields, and what a Submit may store
// Why they need no Python: a chaos test is a function of the scale model, and the model is built from a trace written by hand (as in judgeScaleUnits.test.js), so each
// rule is pinned with a design small enough to count by hand; the end-to-end verdicts of the two real problems are in judgeCalibration.test.js.
const test = require('node:test')
const assert = require('node:assert/strict')
const C = require('../judge/core/constants')
const { collect } = require('../judge/core/profiles')
const { buildScale } = require('../judge/core/scale')
const { buildLayout } = require('../judge/core/parts')
const { runScaleTests } = require('../judge/core/scaleTests')
const { runChaos } = require('../judge/core/chaosTests')
const { trafficAt } = require('../judge/core/timeline')
const { scaleOf } = require('../judge/core/generic')
const { validateJudge, publicJudge } = require('../models/Judge')
const { toStored } = require('../services/submissionResult')
const d = require('./fixtures/ordersDesign')
const { lookup } = d

const run = (root, kind, part, fn) => ({ root, kind, part, fn, ok: true })
const ev = (root, part, op, target, extra = {}) => ({ root, part, fn: 'f', op, target, ...extra })

// The design: f1 (80 % of the traffic) reads a two-node cache and the database on a miss; f2 (20 %) calls a ledger service in the other zone and publishes; a queue
// hands each message to a handler that writes the database and calls an outside service. peakRps 400, so every part is well under its limit until a test makes it not be.
// one instance each, so losing a server loses the whole part (a part with one unit is removed entirely, JUDGE.md 5.5)
const ONE = { instances: 1, autoscale: false }
const DESIGN = (cacheNodes = 2) => {
  const node = (id, component, extra = {}) => ({ id, component, pos: [0, 0, 0], ...extra })
  const canvas = {
    v: 1,
    nodes: [
      node('app', 'client', { app: 'c' }),
      node('lb', 'load-balancer'),
      node('a1', 'server', { file: 'svc.py', parent: 'za', props: ONE }),
      node('a2', 'server', { file: 'svc.py', parent: 'za', props: ONE }),
      node('a3', 'server', { file: 'svc2.py', parent: 'za', props: ONE }),
      node('l1', 'server', { file: 'led.py', parent: 'zb', props: ONE }),
      node('db', 'sql-database', { file: 'db.py', props: { replicas: 1 } }),
      node('cc', 'cache', { file: 'c.py', props: { nodes: cacheNodes } }),
      node('q', 'queue', { file: 'ev.py' }),
      node('h', 'server', { file: 'hnd.py', props: ONE }),
      node('push', 'external-service', { label: 'Push' })
    ],
    groups: [{ id: 'za', kind: 'zone', label: 'Zone A', pos: [0, 0, 0], size: [1, 1] }, { id: 'zb', kind: 'zone', label: 'Zone B', pos: [0, 0, 0], size: [1, 1] }],
    edges: [['app', 'lb'], ['lb', 'a1'], ['lb', 'a2'], ['lb', 'a3'], ['a1', 'cc'], ['a2', 'cc'], ['a1', 'db'], ['a2', 'db'], ['a3', 'l1'], ['l1', 'db'], ['a3', 'q'], ['q', 'h'], ['h', 'db'], ['h', 'push']].map(([from, to]) => ({ from, to }))
  }
  const judge = {
    functions: [{ name: 'f1', client: 'c', share: 0.8, latencyMs: 200 }, { name: 'f2', client: 'c', share: 0.2, latencyMs: 400 }],
    traffic: { peakRps: 400 },
    externals: [{ name: 'push' }],
    caps: { instances: 40, maxInstances: 40, replicas: 5, shards: 8, nodes: 12, partitions: 64 }
  }
  const declared = { handlers: [{ topic: 'ev', service: 'hnd', fn: 'on_ev' }], schedules: [], caches: {}, topics: {} }
  const res = {
    runs: [run(1, 'call', 'svc', 'f1'), run(2, 'call', 'svc', 'f1'), run(3, 'call', 'svc2', 'f2'), run(4, 'handler', 'hnd', 'on_ev')],
    trace: [
      ev(1, 'svc', 'cache_get', 'c.cache', { hit: false }), ev(1, 'svc', 'db_read', 'db.T', { access: 'key', behind: 'c' }), ev(1, 'svc', 'cache_set', 'c.cache', { ttl: null, behind: 'c' }),
      ev(2, 'svc', 'cache_get', 'c.cache', { hit: true }),
      ev(3, 'svc2', 'call', 'led.post'), ev(3, 'led', 'db_write', 'db.T', {}), ev(3, 'svc2', 'publish', 'ev.topic'),
      ev(4, 'hnd', 'db_write', 'db.T', {}), ev(4, 'hnd', 'external', 'push.send')
    ],
    declared
  }
  const { classes } = collect([res])
  const layout = buildLayout(canvas, lookup)
  // the hit ratio of the cache is 0.9 as the problem says; a chaos test that kills a cache node asks for it scaled (scaleStage.js does the same)
  const build = (cold, over = {}) => buildScale({ canvas, layout, lookup, judge: { ...judge, ...over }, raws: classes, hitOf: (fn, cache) => 0.9 * (cold && cold.has(cache) ? cold.get(cache) : 1), declared })
  const cache = new Map()
  const coldModel = (f) => {
    const key = [...f].join(';')
    if (!cache.has(key)) cache.set(key, build(f))
    return cache.get(key)
  }
  return { canvas, judge, model: build(), build, coldModel }
}

// a chaos test as a judge file would write it
const chaos = (events, pass, extra = {}) => ({ id: 'c', title: 'a chaos test', kind: 'chaos', events, pass, ...extra })
const go = (t, over = {}, cacheNodes = 2) => {
  const { model, judge, coldModel } = DESIGN(cacheNodes)
  return runChaos(model, t, { exact: true, judge, coldModel, ...over })
}
const series = (r, name) => r.series.parts.find((p) => p.name === name)
const err = (r, fn) => r.series.functions.find((f) => f.name === fn).errorRate

// Intent: with no event a run is steady: every second the same, no error, no queue, 60 values per series
test('a chaos run with nothing going wrong is steady for all 60 seconds', () => {
  const r = go(chaos([{ at: 5, until: 6, kind: 'slow', target: 'a1', factor: 1.01 }], { maxErrorRate: 0.01 }))
  assert.equal(r.ok, true)
  assert.equal(r.series.seconds, C.CHAOS_SECONDS)
  assert.equal(r.series.parts.find((p) => p.name === 'a3').busy.length, 60)
  assert.ok(r.series.functions.every((f) => f.errorRate.every((e) => e === 0)))
  assert.ok(r.series.parts.find((p) => p.name === 'q').queue.every((x) => x === 0), 'the queue never fell behind')
})

// Intent: a kill that leaves a path costs capacity only: with two servers for f1, killing one leaves the other at twice the busy figure and no error, and it comes back at `until`
test('killing one of two servers doubles the other\'s busy figure for the length of the event and fails nobody', () => {
  const r = go(chaos([{ at: 20, until: 40, kind: 'kill', target: 'a1' }], { maxErrorRate: 0.01, recoverWithinS: 10 }))
  assert.equal(r.ok, true, JSON.stringify(r.problem))
  const a2 = series(r, 'a2').busy
  assert.equal(a2[19], a2[0])
  assert.ok(Math.abs(a2[25] - 2 * a2[0]) < 1e-9, `${a2[0]} -> ${a2[25]}`)
  assert.equal(a2[40], a2[0], 'the server is back at until')
  assert.equal(series(r, 'a1').busy[25], 0, 'a dead server carries nothing')
})

// Intent: losing the only path fails the function for exactly the seconds the part is gone, and the verdict names the event, the function, the part and the number
test('a part with no second unit that dies fails its function, and the message names the event, the function, the part and the number', () => {
  const r = go(chaos([{ at: 20, until: 40, kind: 'kill', target: 'l1' }], { maxErrorRate: 0.01, recoverWithinS: 10 }))
  assert.equal(r.ok, false)
  const e = err(r, 'f2')
  assert.deepEqual([e[19], e[20], e[39], e[40]], [0, 1, 1, 0], 'f2 has no path while the ledger is gone')
  assert.equal(err(r, 'f1').every((x) => x === 0), true, 'f1 never needed it')
  assert.match(r.problem.text, /^f2: 100 % of its requests fail 10 s after l1 is killed, the test allows 1 % after 10 s/)
  assert.deepEqual(r.problem.parts, [])
  // a Submit says only that the limit was passed
  const s = go(chaos([{ at: 20, until: 40, kind: 'kill', target: 'l1' }], { maxErrorRate: 0.01, recoverWithinS: 10 }), { exact: false })
  assert.match(s.problem.text, /^f2: more than the allowed share of its requests fail 10 s after l1 is killed, over what the test allows/)
  assert.ok(!/100/.test(s.problem.text))
})

// Intent: recoverWithinS is the grace after the first event starts: the same outage passes when the test allows it that long, and a second before the event also counts
test('the recovery time is measured from the start of the event, and errors before the event are not excused', () => {
  const ev1 = [{ at: 20, until: 25, kind: 'kill', target: 'l1' }]
  assert.equal(go(chaos(ev1, { maxErrorRate: 0.01, recoverWithinS: 5 })).ok, true, 'the outage lasts 5 s and the test allows 5 s')
  assert.equal(go(chaos(ev1, { maxErrorRate: 0.01, recoverWithinS: 4 })).ok, false)
  assert.equal(go(chaos(ev1, { maxErrorRate: 1 })).ok, true, 'a limit of 100 % lets anything pass')
  // a design that cannot carry the traffic fails before anything happens: a spike at second 2 is not the event's doing, and the message says so
  const early = go(chaos([{ at: 30, until: 31, kind: 'slow', target: 'a3', factor: 1.5 }], { maxErrorRate: 0, recoverWithinS: 2 }, { traffic: { shape: 'spike', scale: 1, at: 2, for: 3, by: 10 } }))
  assert.equal(early.ok, false)
  assert.match(early.problem.text, /^f2: .* 2 s in, before anything went wrong/)
})

// Intent: a killed handler part leaves the queue with no consumer, so its backlog grows by the arrival rate each second, and after the part is back it is worked off at the
// spare capacity: the drain test passes only when that is quick enough
test('a queue whose only handler is killed grows by its arrival rate and drains afterwards, and drainWithinS judges how fast', () => {
  const arrival = 400 * 0.2 // f2's messages a second
  const ok = go(chaos([{ at: 20, until: 40, kind: 'kill', target: 'h' }], { drainWithinS: 20 }))
  const q = series(ok, 'q').queue
  assert.equal(q[19], 0)
  assert.ok(Math.abs(q[20] - arrival) < 0.1 && Math.abs(q[39] - 20 * arrival) < 1, `${q[20]} ${q[39]}`)
  assert.ok(q[59] < C.CHAOS_DRAINED_AT, 'the handler works the backlog off quickly: its part is nearly idle')
  assert.equal(ok.ok, true)
  // the backlog is still there a second after the part is back
  const late = go(chaos([{ at: 20, until: 40, kind: 'kill', target: 'h' }], { drainWithinS: 1 }))
  assert.equal(late.ok, false)
  assert.match(late.problem.text, /^on_ev: \d+ messages are still waiting 1 s after h is killed/)
})

// Intent: slow multiplies the part's busy figure (a request that takes f times as long holds its unit f times as long), so a part under 20 % busy is over 100 % at x5;
// requests then fail, and the handlers that need it are stopped until it recovers
test('slowing a part 5 x multiplies its busy figure, fails what it cannot serve and stops the handlers that need it', () => {
  const r = go(chaos([{ at: 20, until: 30, kind: 'slow', target: 'busiest_store', factor: 5 }], { drainWithinS: 30 }))
  const db = series(r, 'db').busy
  assert.ok(Math.abs(db[25] - 5 * db[0]) < 0.02, `${db[0]} -> ${db[25]}`)
  const q = series(r, 'q').queue
  assert.equal(r.ok, true, 'a quiet design catches up')
  assert.ok(q[29] > 0 || db[25] < 1, 'the queue only falls behind when the store is over its limit')
  // at x20 the store is over 100 %, so reads fail and the handler stands still
  const hard = go(chaos([{ at: 20, until: 30, kind: 'slow', target: 'db', factor: 20 }], { drainWithinS: 30 }))
  assert.ok(err(hard, 'f1')[25] > 0, 'f1 reads the database on a miss')
  assert.ok(series(hard, 'q').queue[29] > 0)
  assert.ok(series(hard, 'q').queue[59] < C.CHAOS_DRAINED_AT)
})

// Intent: an outside service that times out fails the functions that call it and stops the handlers that call it (their queue grows); the others are untouched
test('a timeout of an outside service stops the handler that calls it, and the queue is worked off afterwards', () => {
  const r = go(chaos([{ at: 10, until: 20, kind: 'timeout', target: 'push' }], { drainWithinS: 30 }))
  const q = series(r, 'q').queue
  assert.ok(q[19] > 0 && q[9] === 0)
  assert.equal(r.ok, true)
  assert.ok(q[59] < C.CHAOS_DRAINED_AT)
  assert.ok(r.series.functions.every((f) => f.errorRate.every((e) => e === 0)), 'f1 and f2 do not call it')
  // the deadline counts from the end of the event: a second later the backlog of 10 s is still being worked off
  const t = chaos([{ at: 10, until: 20, kind: 'timeout', target: 'push' }], { drainWithinS: 1 })
  assert.equal(go(t).ok, false)
})

// Intent: split cuts the arrows between parts drawn in different zones, so f2 (its server in one zone, the ledger in the other) loses its path while the zones are cut
test('a split cuts the arrows between zones and f2, which crosses them, loses its path', () => {
  const r = go(chaos([{ at: 20, until: 40, kind: 'split' }], { maxErrorRate: 0.01, recoverWithinS: 5 }))
  assert.equal(r.ok, false)
  assert.equal(err(r, 'f2')[25], 1)
  assert.equal(err(r, 'f2')[45], 0)
  assert.equal(err(r, 'f1')[25], 0, 'f1 never crosses a zone')
  assert.match(r.problem.text, /^f2: 100 % of its requests fail \d+ s after the zones are cut off from each other/)
  // naming a zone cuts only the arrows that touch it, and a zone that is not drawn is not a target
  assert.equal(go(chaos([{ at: 20, until: 40, kind: 'split', target: 'Zone B' }], { maxErrorRate: 0.01 })).ok, false)
})

// Intent: a killed cache node does not fail the callers, it goes cold: the hit ratio falls by the node's share of the keys, the store takes the extra misses, and
// the cache stays cold for CHAOS_WARMUP_S after the node is back
test('killing a cache node lowers its hit ratio, the database takes the misses, and the cold start outlasts the event by the warm-up', () => {
  const r = go(chaos([{ at: 20, until: 30, kind: 'kill', target: 'cc' }], { maxErrorRate: 0.01 }))
  assert.equal(r.ok, true)
  const db = series(r, 'db').busy
  assert.ok(db[25] > db[10] * 1.01, `the database is busier while the cache is cold: ${db[10]} -> ${db[25]}`)
  assert.ok(db[35] > db[10] * 1.01, 'and still is a few seconds after the node is back')
  assert.ok(Math.abs(db[45] - db[10]) < 1e-9, `warm again after ${C.CHAOS_WARMUP_S} s: ${db[45]}`)
  // a cache of one node loses all its keys: every get misses, which is worse for the database than half of them
  const one = go(chaos([{ at: 20, until: 30, kind: 'kill', target: 'cc' }], { maxErrorRate: 0.01 }), {}, 1)
  assert.ok(series(one, 'db').busy[25] > db[25], `${series(one, 'db').busy[25]} vs ${db[25]}`)
  assert.equal(series(one, 'cc').busy[25] > 0, true, 'the empty cache is still there and still asked')
})

// Intent: each_part is one run per part that can lose a unit, the first failing run ends the test and names its part; a design where every part has a spare passes
test('each_part kills every part on a request path in turn, and the failing one is named', () => {
  const r = go(chaos([{ at: 20, until: 40, kind: 'kill', target: 'each_part' }], { maxErrorRate: 0.01, recoverWithinS: 10 }))
  assert.equal(r.ok, false)
  assert.ok(r.detail.runs >= 5)
  // the ledger has one instance and f2 cannot be served without it
  assert.match(r.problem.text, /^f2: /)
  assert.equal(r.series.scenario.length > 0, true)
})

// Intent: the traffic shapes are the multiplier of each second: flat, a ramp across the run, and a spike for a few seconds; a spike over the capacity is seen in the series
test('the traffic shapes: flat, ramp and spike', () => {
  assert.equal(trafficAt(undefined, 7), 1)
  assert.equal(trafficAt({ shape: 'flat', scale: 2 }, 30), 2)
  assert.equal(trafficAt({ shape: 'ramp', from: 0.5, to: 1.5 }, 0), 0.5 + 0.5 / 60)
  assert.ok(trafficAt({ shape: 'ramp', from: 0.5, to: 1.5 }, 59) > 1.49)
  const spike = { shape: 'spike', scale: 1, at: 10, for: 5, by: 3 }
  assert.deepEqual([9, 10, 14, 15].map((t) => trafficAt(spike, t)), [1, 3, 3, 1])
  const r = go(chaos([{ at: 0, until: 1, kind: 'slow', target: 'a3', factor: 1.1 }], { maxErrorRate: 0.01 }, { traffic: { shape: 'spike', scale: 1, at: 10, for: 5, by: 10 } }))
  assert.equal(r.series.traffic[12], 10)
  assert.ok(err(r, 'f2')[12] > 0, 'a3 cannot take 10 x the peak')
  assert.equal(err(r, 'f2')[20], 0)
  assert.equal(r.ok, false, 'errors outside the allowed window fail the test')
})

// Intent: a flat run costs a few passes and not 60, and an each_part test shares the routing of every state between its runs
test('a chaos test routes each state once: a flat run needs a few passes, not one a second', () => {
  const { model, judge, coldModel } = DESIGN()
  let n = 0
  const pass = model.pass
  model.pass = (...a) => { n += 1; return pass(...a) }
  runChaos(model, chaos([{ at: 20, until: 40, kind: 'kill', target: 'a1' }], { maxErrorRate: 0.01 }), { exact: true, judge, coldModel })
  assert.ok(n <= 4, `${n} passes`)
})

// Intent: the chaos tests are the last of the scale tests and their verdict is Not Fault Tolerant; a hidden one shows its title and message and no series
test('runScaleTests puts chaos after the load tests, fails as Not Fault Tolerant, and gives a hidden test no series', () => {
  const { model, judge, coldModel } = DESIGN()
  const tests = [
    chaos([{ at: 20, until: 40, kind: 'kill', target: 'a1' }], { maxErrorRate: 0.01 }, { id: 'visible-one' }),
    chaos([{ at: 20, until: 40, kind: 'kill', target: 'l1' }], { maxErrorRate: 0.01, recoverWithinS: 10 }, { id: 'hidden-one', hidden: true }),
    { id: 'peak', kind: 'load', scale: 1 }
  ]
  const r = runScaleTests(model, tests, { mode: 'run', judge, coldModel })
  assert.deepEqual(r.tests.map((t) => t.id), ['peak', 'visible-one', 'hidden-one'])
  assert.equal(r.failure.verdict, 'Not Fault Tolerant')
  assert.deepEqual(Object.keys(r.series), ['visible-one'], 'the hidden test has no series')
  assert.equal(r.failure.failed.hidden, true)
})

// Intent: the generic defaults of JUDGE.md 8.10 and their tuning
test('the generic chaos defaults are a part that dies and a hidden slow store, tunable and switchable', () => {
  const [dies, slow] = scaleOf({}).filter((t) => t.kind === 'chaos')
  assert.deepEqual(dies.events, [{ at: 20, until: 40, kind: 'kill', target: 'each_part' }])
  assert.deepEqual(dies.pass, { maxErrorRate: 0.01, recoverWithinS: 10 })
  assert.equal(dies.hidden, undefined)
  assert.deepEqual(slow.events, [{ at: 20, until: 40, kind: 'slow', target: 'busiest_store', factor: 5 }])
  assert.deepEqual(slow.pass, { drainWithinS: 20 })
  assert.equal(slow.hidden, true)
  assert.ok([dies, slow].every((t) => t.group === 'generic'))
  const tuned = scaleOf({ generic: { chaos: { partDies: { recoverWithinS: 5 }, slowStore: { factor: 3, forS: 10, drainWithinS: 30 } } } }).filter((t) => t.kind === 'chaos')
  assert.equal(tuned[0].pass.recoverWithinS, 5)
  assert.deepEqual([tuned[1].events[0].until, tuned[1].events[0].factor, tuned[1].pass.drainWithinS], [30, 3, 30])
  assert.deepEqual(scaleOf({ generic: { chaos: { slowStore: false } } }).filter((t) => t.kind === 'chaos').map((t) => t.id), ['part-dies'])
  assert.deepEqual(scaleOf({ generic: { chaos: false } }).filter((t) => t.kind === 'chaos'), [])
  // a problem's own scale array is its own choice: no chaos unless it lists one
  assert.deepEqual(scaleOf({ scale: [] }), [])
})

// Intent: a chaos test and the generic block are checked like the rest of the file, each wrong field named by its path (a typo must not leave a test that injects nothing)
test('the validator accepts chaos tests and names what is wrong in them', () => {
  const base = () => {
    const j = d.judge()
    delete j.scale
    return j
  }
  const FILE = 'order-status-updates.json'
  const withTest = (t) => {
    const j = base()
    j.scale = [t]
    return validateJudge(j, FILE).join('\n')
  }
  const good = { id: 'chaos1', kind: 'chaos', events: [{ at: 5, until: 15, kind: 'kill', target: 'each_part' }, { kind: 'timeout', target: j0ExternalName() }], traffic: { shape: 'ramp', from: 0.5, to: 1 }, pass: { maxErrorRate: 0.01, recoverWithinS: 10, drainWithinS: 20 } }
  assert.equal(withTest(good), '')
  const bad = (edit, pattern) => {
    const t = structuredClone(good)
    edit(t)
    assert.match(withTest(t), pattern)
  }
  bad((t) => { t.events = [] }, /events must be a list of 1 to 6 events/)
  bad((t) => { t.events[0].kind = 'explode' }, /events\[0\]\.kind must be one of kill, slow, timeout, split/)
  bad((t) => { t.events[0].at = 60 }, /events\[0\]\.at must be a whole second from 0 to 59/)
  bad((t) => { t.events[0].until = 3 }, /events\[0\]\.until must be a whole second after "at"/)
  bad((t) => { delete t.events[0].target }, /events\[0\]\.target must say what the event hits/)
  bad((t) => { t.events[1].target = 'nobody' }, /events\[1\]\.target must be one of the problem's outside services/)
  bad((t) => { t.events[0].kind = 'slow' }, /events\[0\]\.factor must be a number above 1/)
  bad((t) => { t.events[0].factor = 2 }, /events\[0\]\.factor is only for a slow event/)
  bad((t) => { t.events[0].color = 'red' }, /events\[0\]\.color is not a field of an event/)
  bad((t) => { t.traffic.shape = 'sine' }, /traffic\.shape must be one of flat, ramp, spike/)
  bad((t) => { delete t.traffic.to }, /a ramp needs "from" and "to"/)
  bad((t) => { t.traffic.at = 3 }, /traffic\.at is not a field of a ramp shape/)
  bad((t) => { t.pass = {} }, /pass must ask for something/)
  bad((t) => { t.pass.maxErrorRate = 5 }, /pass\.maxErrorRate must be a share from 0 to 1/)
  bad((t) => { t.pass.extra = 1 }, /pass\.extra is not a pass criterion/)
  bad((t) => { t.pass.drainWithinS = 50 }, /drainWithinS ends at second 65, after the 60 simulated seconds/)
  bad((t) => { delete t.pass.maxErrorRate }, /recoverWithinS must be a whole number of seconds up to 60, and goes with maxErrorRate/)
  bad((t) => { t.title = 3 }, /title must be a non-empty string/)
  // the generic block
  const g = base()
  g.generic = { chaos: { partDies: { maxErrorRate: 0.02, recoverWithinS: 5 }, slowStore: { factor: 3, forS: 10, drainWithinS: 30 } } }
  assert.deepEqual(validateJudge(g, FILE), [])
  g.generic = { chaos: false }
  assert.deepEqual(validateJudge(g, FILE), [])
  const badG = (chaos, pattern) => {
    const j = base()
    j.generic = { chaos }
    assert.match(validateJudge(j, FILE).join('\n'), pattern)
  }
  badG('yes', /generic\.chaos must be false or an object/)
  badG({ nope: false }, /generic\.chaos\.nope is not a known field/)
  badG({ partDies: { maxErrorRate: 2 } }, /generic\.chaos\.partDies\.maxErrorRate must be a share/)
  badG({ slowStore: { factor: 1 } }, /generic\.chaos\.slowStore\.factor must be a number above 1/)
  badG({ slowStore: { forS: 30, drainWithinS: 30 } }, /must end within the 60 simulated seconds/)
  badG({ partDies: { speed: 1 } }, /generic\.chaos\.partDies\.speed is not a known field/)
})
// the name of the first outside service of the fixture's judge file
function j0ExternalName() {
  return d.judge().externals[0].name
}

// Intent: the public judge file carries a visible chaos test in full (Run needs its events) and a hidden one as its title only
test('the public judge file lists a visible chaos test in full and a hidden one as a title', () => {
  const j = d.judge()
  delete j.scale
  const pub = publicJudge(j)
  const visible = pub.tests.visible.find((t) => t.id === 'part-dies')
  assert.equal(visible.kind, 'chaos')
  assert.equal(visible.group, 'generic')
  assert.ok(Array.isArray(visible.events) && visible.pass)
  assert.deepEqual(pub.tests.hidden.find((t) => t.id === 'slow-store'), { id: 'slow-store', title: 'generic: the busiest database slows down', group: 'generic' })
})

// Intent: JUDGE.md 7.2: a Submit stores a series only in bands and only for a visible test; an exact series (a Run's) or one for a hidden test is dropped, not trusted
test('a stored result keeps the bands of a visible chaos test and drops a hidden one\'s series or an exact one', () => {
  const sub = (opts) => {
    const { model, judge, coldModel } = DESIGN()
    return runScaleTests(model, [
      chaos([{ at: 20, until: 40, kind: 'kill', target: 'a1' }], { maxErrorRate: 0.01 }, { id: 'shown' }),
      chaos([{ at: 20, until: 40, kind: 'kill', target: 'a2' }], { maxErrorRate: 0.01 }, { id: 'secret', hidden: true })
    ], { mode: opts.mode, judge, coldModel })
  }
  const wrap = (scale) => ({ verdict: 'Accepted', passed: 1, total: 1, hiddenPassed: true, results: [], hints: [], scale })
  const submit = sub({ mode: 'submit' })
  const stored = JSON.parse(toStored(wrap({ ...submit, tests: submit.tests })).result)
  assert.deepEqual(Object.keys(stored.scale.series), ['shown'])
  const s = stored.scale.series.shown
  assert.equal(s.bands, true)
  assert.ok(s.parts.every((p) => p.busy.every((b) => b === 0 || b === 1 || b === 2)))
  assert.equal(s.parts.find((p) => p.name === 'a2').busy[25], 0, 'under 70 % busy')
  // a result whose series is exact (a Run's) or hidden is refused
  const exact = sub({ mode: 'run' })
  assert.deepEqual(JSON.parse(toStored(wrap(exact)).result).scale.series, {})
  const forged = { ...submit, series: { ...submit.series, secret: submit.series.shown } }
  assert.deepEqual(Object.keys(JSON.parse(toStored(wrap(forged)).result).scale.series), ['shown'])
})
