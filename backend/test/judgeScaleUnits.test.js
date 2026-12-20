// Tests of the pieces of the scale stage on their own (JUDGE.md 5.4 to 5.6): profiles from a trace, the hit ratio, review hints, the shared model, routing of a pass, bands.
// No Python: a trace is plain data, so each rule is pinned with a hand-written trace; the end-to-end verdicts are in judgeScale.test.js.
const test = require('node:test')
const assert = require('node:assert/strict')
const C = require('../judge/core/constants')
const { collect, compile, costOf, chooseProfiles, mergeCacheFacts, hitRatios } = require('../judge/core/profiles')
const { reviewHints } = require('../judge/core/review')
const { capacityOf, utilisationOf, queueingFactor, statusOf, singlePointOfFailure } = require('../judge/core/simModel')
const { buildScale } = require('../judge/core/scale')
const { runScaleTests, bandOf, busyBand } = require('../judge/core/scaleTests')
const { buildLayout } = require('../judge/core/parts')
const { lookup } = require('./fixtures/ordersDesign')

// a scenario result as the engine returns it: the runs of profiled kinds and the trace events of everything the code did
// a profiled run as the engine records it
const run = (root, kind, part, fn, ok = true) => ({ root, kind, part, fn, ok })
// a trace event; the function is `f` unless a test says otherwise
const ev = (root, part, op, target, extra = {}) => ({ root, part, fn: 'f', op, target, ...extra })
// a scenario result as scaleStage reads it: its runs, its trace and what the reader's files declared
const scenario = (runs, trace, declared) => ({ runs, trace, ...(declared && { declared }) })

// ---- profiles (JUDGE.md 5.4) ----

// Intent: a profile is the average over the successful calls, so a failed call's work is not in it, and a scan weighs SCAN_COST reads
test('a profile averages the successful runs, weighs a scan SCAN_COST, and ignores a failed run and the work of a file load', () => {
  const res = scenario(
    [run(1, 'call', 'svc', 'f'), run(2, 'call', 'svc', 'f'), run(3, 'call', 'svc', 'f', false)],
    [
      ev(1, 'svc', 'db_read', 'store.T', { access: 'key' }),
      ev(2, 'svc', 'db_read', 'store.T', { access: 'scan' }),
      ev(2, 'svc', 'db_write', 'store.T', { access: 'write' }),
      ev(3, 'svc', 'db_read', 'store.T', { access: 'key' }),
      ev(99, 'svc', 'db_read', 'store.T', { access: 'key' }) // made while a file loaded: no run owns it
    ]
  )
  const { classes } = collect([res])
  const c = compile(classes.get('f'), () => 0)
  assert.equal(c.runs, 2)
  const w = (t) => c.events.filter((e) => e.t === t).reduce((a, e) => a + e.w, 0)
  assert.equal(w('read'), (1 + C.SCAN_COST) / 2)
  assert.equal(w('write'), 0.5)
})

// Intent: a call to another part is an invocation of it, but a call to the part's own file is an ordinary function call, which no part serves
test('a call to another service counts as an invocation of it; a call to the same file does not', () => {
  const res = scenario([run(1, 'call', 'a', 'f')], [ev(1, 'a', 'call', 'b.g'), ev(1, 'a', 'call', 'a.h'), ev(1, 'b', 'db_read', 'store.T', { access: 'key' })])
  const c = compile(collect([res]).classes.get('f'), () => 0)
  assert.deepEqual([...c.inv], [['a', 1], ['b', 1]])
  assert.deepEqual(c.events.map((e) => [e.stem, e.t, e.target]).sort(), [['a', 'call', 'b'], ['b', 'read', 'store']].sort())
})

// Intent: JUDGE.md 5.4, every cache get is one cached read whether it hit or missed; what a miss costs is learned from the reads behind the missed get
// and charged on the share of gets that miss under the problem's ratio, so a hit seen in a test never lowers the profile on top of the ratio
test('a cache get is always one cached read and the store read behind a miss is charged on the miss share only', () => {
  // two runs: the first misses (and reads the store, then fills the cache), the second hits
  const res = scenario(
    [run(1, 'call', 'svc', 'f'), run(2, 'call', 'svc', 'f')],
    [
      ev(1, 'svc', 'cache_get', 'c.cache', { hit: false }),
      ev(1, 'svc', 'db_read', 'store.T', { access: 'key', behind: 'c' }),
      ev(1, 'svc', 'cache_set', 'c.cache', { ttl: null, behind: 'c' }),
      ev(2, 'svc', 'cache_get', 'c.cache', { hit: true })
    ]
  )
  const raw = collect([res]).classes.get('f')
  const at = (h) => {
    const c = compile(raw, () => h)
    const sum = (t) => c.events.filter((e) => e.t === t).reduce((a, e) => a + e.w, 0)
    return { get: sum('cget'), read: sum('read'), set: sum('cset') }
  }
  assert.deepEqual(at(0), { get: 1, read: 1, set: 1 }, 'with no hits every get misses: one store read and one fill per call')
  const nine = at(0.9)
  assert.equal(nine.get, 1)
  assert.ok(Math.abs(nine.read - 0.1) < 1e-12 && Math.abs(nine.set - 0.1) < 1e-12, JSON.stringify(nine))
  assert.deepEqual(at(1), { get: 1, read: 0, set: 0 }, 'a ratio of 1 leaves only the cached read')
})

// Intent: Submit keeps, for each function, the more expensive of the visible and the hidden profile (JUDGE.md 5.4)
test('the more expensive of the visible and the hidden profile is kept, the visible one on a tie, and a function seen on one side only is kept', () => {
  const visible = collect([scenario([run(1, 'call', 'svc', 'f'), run(2, 'call', 'svc', 'g')], [ev(1, 'svc', 'db_read', 'store.T', { access: 'key' }), ev(2, 'svc', 'db_read', 'store.T', { access: 'key' })])])
  const hidden = collect([scenario([run(1, 'call', 'svc', 'f'), run(2, 'call', 'svc', 'g'), run(3, 'call', 'svc', 'h')], [ev(1, 'svc', 'db_read', 'store.T', { access: 'scan' }), ev(2, 'svc', 'db_read', 'store.T', { access: 'key' }), ev(3, 'svc', 'db_write', 'store.T', {})])])
  const chosen = chooseProfiles(visible, hidden, () => 0)
  assert.equal(chosen.get('f'), hidden.classes.get('f'), 'the hidden scan is more expensive')
  assert.equal(chosen.get('g'), visible.classes.get('g'), 'a tie keeps the visible one')
  assert.equal(chosen.get('h'), hidden.classes.get('h'), 'only the hidden scenarios ran it')
  assert.ok(costOf(hidden.classes.get('f'), 0) > costOf(visible.classes.get('f'), 0))
  assert.equal(chooseProfiles(visible, null, () => 0).get('f'), visible.classes.get('f'), 'Run has no hidden profile')
})

// ---- the problem's hit ratio (JUDGE.md 5.4) ----

// the cache fixtures: two functions sharing one cache, each with the problem's numbers
const FUNCTIONS = [
  { name: 'a', hitRatio: 0.9, workingSet: 1000, ttlFullSeconds: 100 },
  { name: 'b', hitRatio: 0.5, workingSet: 3000, ttlFullSeconds: 100 },
  { name: 'plain' }
]
// raw profiles of functions that read the cache `c` once and miss once
const rawsReading = (...names) => new Map(names.map((n) => [n, { cget: new Map([['c', { gets: 1, misses: 1 }]]) }]))
// what the traces say about the cache `c`: gets, sets and the shortest TTL it was set with
const facts = (gets, sets, minSetTtl = null) => new Map([['c', { gets, sets, minSetTtl }]])

// Intent: the ratio is the problem's, scaled down by a cache too small for the working sets sharing it and by a TTL shorter than the data stays useful
test('the hit ratio is the problem\'s times the size factor times the TTL factor', () => {
  const raws = rawsReading('a', 'b')
  // max_items 2000 against working sets 1000 + 3000 shared: half of what is needed
  assert.equal(hitRatios(raws, FUNCTIONS, { c: { ttl: null, maxItems: 2000 } }, facts(1, 1))('a', 'c'), 0.9 * 0.5)
  assert.equal(hitRatios(raws, FUNCTIONS, { c: { ttl: null, maxItems: 2000 } }, facts(1, 1))('b', 'c'), 0.5 * 0.5)
  // a cache big enough, and no limit at all, earn the full ratio
  assert.equal(hitRatios(raws, FUNCTIONS, { c: { ttl: null, maxItems: 100000 } }, facts(1, 1))('a', 'c'), 0.9)
  assert.equal(hitRatios(raws, FUNCTIONS, { c: { ttl: null, maxItems: null } }, facts(1, 1))('a', 'c'), 0.9)
  // a TTL of 10 seconds where the data is useful for 100: a tenth
  assert.ok(Math.abs(hitRatios(raws, FUNCTIONS, { c: { ttl: 10, maxItems: null } }, facts(1, 1))('a', 'c') - 0.09) < 1e-12)
})

// Intent: "the shortest of the file's ttl_seconds and every ttl= passed to set in any trace" (a short TTL set by a handler counts too)
test('the shortest TTL wins, whether the file or a set in a trace gave it', () => {
  const raws = rawsReading('a')
  const h = (ttl, setTtl) => hitRatios(raws, FUNCTIONS, { c: { ttl, maxItems: null } }, facts(1, 1, setTtl))('a', 'c')
  assert.ok(Math.abs(h(300, 5) - 0.9 * 0.05) < 1e-12, 'a set with ttl=5 beats a file TTL of 300')
  assert.ok(Math.abs(h(5, 300) - 0.9 * 0.05) < 1e-12, 'a file TTL of 5 beats a set with ttl=300')
  assert.equal(h(null, null), 0.9, 'no TTL at all counts as 1')
})

// Intent: "A cache only counts when some trace reads it and some trace fills it", and a function with no ratio treats every cached read as a miss
test('a cache nobody fills or nobody reads earns nothing, and a function with no hit ratio never hits', () => {
  const raws = rawsReading('a', 'plain')
  const st = { c: { ttl: null, maxItems: null } }
  assert.equal(hitRatios(raws, FUNCTIONS, st, facts(3, 0))('a', 'c'), 0, 'read but never written')
  assert.equal(hitRatios(raws, FUNCTIONS, st, facts(0, 3))('a', 'c'), 0, 'written but never read')
  assert.equal(hitRatios(raws, FUNCTIONS, st, new Map())('a', 'c'), 0, 'never touched')
  assert.equal(hitRatios(raws, FUNCTIONS, st, facts(1, 1))('plain', 'c'), 0, 'no hitRatio in the problem')
  assert.equal(hitRatios(raws, FUNCTIONS, st, facts(1, 1))('missing', 'c'), 0, 'not a contract function')
})

// Intent: the facts of the visible and the hidden traces together decide whether a cache counts (a fill in a hidden test may be its only one)
test('cache facts add up across the visible and the hidden scenarios', () => {
  const m = mergeCacheFacts(new Map([['c', { gets: 2, sets: 0, minSetTtl: null }]]), new Map([['c', { gets: 0, sets: 1, minSetTtl: 30 }]]))
  assert.deepEqual(m.get('c'), { gets: 2, sets: 1, minSetTtl: 30 })
})

// ---- the review hints (JUDGE.md 5.6) ----

// Intent: each hint of 5.6 is read from the visible traces, with the file and line for a scan
test('the review finds a scan, a call nobody waits for, a one-sided cache, a split candidate and a handler that never ran', () => {
  const res = scenario(
    [run(1, 'call', 'svc', 'get_a'), run(2, 'call', 'svc', 'get_b')],
    [
      ev(1, 'svc', 'db_read', 'store.Orders', { access: 'scan', fields: ['status'], at: ['svc.py', 12] }),
      ev(1, 'svc', 'db_read', 'store.Orders', { access: 'scan', fields: ['status'], at: ['svc.py', 12] }),
      ev(1, 'svc', 'call', 'audit.log', { ret: 'none' }),
      ev(2, 'svc', 'call', 'audit.log', { ret: 'none' }),
      ev(2, 'svc', 'call', 'mail.send', { ret: 'none' }),
      ev(2, 'svc', 'call', 'mail.send', { ret: 'value' }),
      ev(2, 'svc', 'cache_set', 'c.cache', { ttl: 5 })
    ]
  )
  const { classes, caches } = collect([res])
  const declared = { handlers: [{ topic: 't', service: 'mailer', fn: 'on_t' }], schedules: [{ part: 'sch', service: 'svc', fn: 'tick', every: 60 }], caches: {}, topics: {} }
  const judge = { functions: [{ name: 'get_a', client: 'x', share: 0.9 }, { name: 'get_b', client: 'y', share: 0.1 }] }
  const hints = reviewHints({ results: [res], facts: caches, raws: classes, declared, judge, mode: 'run' })
  const by = (code) => hints.filter((h) => h.code === code)
  assert.equal(by('full_scan').length, 1, 'the same line twice is one hint')
  assert.equal(by('full_scan')[0].line, 12)
  assert.match(by('full_scan')[0].message, /svc\.py line 12: find on Orders by status reads the whole table/)
  assert.deepEqual(by('call_could_publish').map((h) => h.message.match(/calls (\S+) /)[1]), ['audit.log'], 'a call that once returned a value is not a candidate')
  assert.deepEqual(by('cache_never_read').map((h) => h.part), ['c'])
  assert.equal(by('split_candidate').length, 1, 'get_a and get_b run in one service but for different clients, 9 x apart')
  assert.match(by('split_candidate')[0].message, /^svc\.py serves get_a for the x \(90 % of the traffic\) and get_b for the y \(10 % of the traffic\)/)
  assert.deepEqual(by('handler_never_ran').map((h) => h.message), ['on_t never ran in the tests, so its load is not counted'])
  assert.deepEqual(by('schedule_never_ran').map((h) => h.message), ['tick never ran in the tests, so its load is not counted'])
})

// ---- the shared simulator model ----

// Intent: the scale stage and the simulator share one capacity and busy rule, and a managed ceiling is a ceiling for a part that has a capacity
// and the capacity itself for one that has none (JUDGE.md 8.3.1)
test('the managed ceiling caps a part with a capacity and is the capacity of one without', () => {
  const server = lookup.get('server')
  const props = { ...server.defaults, instances: 4 }
  assert.deepEqual(capacityOf(server, props, 0, 0, 0, 0, 0), { read: 2000, write: 2000, instances: 4, streamFactor: 1 })
  assert.equal(capacityOf(server, props, 0, 0, 0, 0, 0, 300).read, 300)
  assert.equal(capacityOf(server, props, 0, 0, 0, 0, 0, 90000).read, 2000)
  const lb = lookup.get('load-balancer')
  assert.deepEqual(capacityOf(lb, {}, 0, 0, 0, 0, 0), { read: null, write: null, instances: null, streamFactor: 1 })
  assert.equal(capacityOf(lb, {}, 0, 0, 0, 0, 0, 500).read, 500)
})

// Intent: the busy figure, the queueing curve and the status are the simulator's: reads and writes share the part's time, 70 % is hot, 100 % overloaded
test('busy figure, queueing factor and status follow the simulator\'s rules', () => {
  const cap = { read: 100, write: 50, instances: null, streamFactor: 1 }
  assert.equal(utilisationOf(cap, 50, 25, 0, 0), 1, 'half of each is the whole part')
  assert.equal(queueingFactor(0.5), 2)
  assert.equal(queueingFactor(1), null)
  assert.equal(queueingFactor(0.999), 10, 'capped')
  assert.deepEqual([0.69, 0.7, 0.99, 1].map(statusOf), ['ok', 'hot', 'hot', 'overloaded'])
  const db = lookup.get('sql-database')
  assert.match(singlePointOfFailure(db, { ...db.defaults, replicas: 0 }, null, 'db'), /^db has no replica/)
  assert.equal(singlePointOfFailure(db, { ...db.defaults, replicas: 1 }, null, 'db'), null)
})

// ---- bands ----

// Intent: JUDGE.md 5.5, the stress score is the largest of the fixed bands the design holds; the half-percent allowance stops the search's stopping
// point from turning a design that holds exactly 2 x into 1.5 x
test('the stress score is the largest fixed band reached, with the search\'s tolerance', () => {
  assert.deepEqual([0.9, 1, 1.4, 1.5, 2, 2.9, 3, 4.9, 7, 19, 50, 99, 100].map(bandOf), [0, 1, 1, 1.5, 2, 2, 3, 3, 5, 10, 50, 50, 100])
  assert.equal(bandOf(1.995), 2, 'a search that stopped at 1.995 held 2 x')
  assert.deepEqual([0.2, 0.7, 0.99, 1, 3].map(busyBand), ['under 70 %', '70-100 %', '70-100 %', 'over 100 %', 'over 100 %'])
})

// ---- the model: routing by function, handlers, schedules, the failure units ----

// a small design: one client, a gateway that routes by function to two services, a database, a queue with a handler service, and a scheduler
const DESIGN = () => {
  const node = (id, component, extra = {}) => ({ id, component, pos: [0, 0, 0], ...extra })
  const canvas = {
    v: 1,
    nodes: [
      node('app', 'client', { app: 'c' }),
      node('gw', 'api-gateway'),
      node('s1', 'server', { file: 'svc_a.py', props: { instances: 1 } }),
      node('s2', 'server', { file: 'svc_b.py', props: { instances: 2 } }),
      node('db', 'sql-database', { file: 'db.py', props: { replicas: 1 } }),
      node('q', 'queue', { file: 'ev.py' }),
      node('h', 'server', { file: 'hnd.py', props: { instances: 1 } }),
      node('sch', 'scheduler', { file: 'sch.py' })
    ],
    groups: [],
    edges: [['app', 'gw'], ['gw', 's1'], ['gw', 's2'], ['s1', 'db'], ['s2', 'db'], ['s1', 'q'], ['q', 'h'], ['h', 'db'], ['sch', 'h']].map(([from, to]) => ({ from, to }))
  }
  const judge = {
    functions: [{ name: 'f1', client: 'c', share: 0.6, latencyMs: 100 }, { name: 'f2', client: 'c', share: 0.4, latencyMs: 100 }],
    traffic: { peakRps: 100 },
    caps: { instances: 40, maxInstances: 40, replicas: 5, shards: 8, nodes: 12, partitions: 64 }
  }
  const declared = { handlers: [{ topic: 'ev', service: 'hnd', fn: 'on_ev' }], schedules: [{ part: 'sch', service: 'hnd', fn: 'tick', every: 10 }], caches: {}, topics: {} }
  // f1 (in svc_a): one read and a publish; f2 (in svc_b): two writes; the handler: one write; the schedule: one scan
  const res = scenario(
    [run(1, 'call', 'svc_a', 'f1'), run(2, 'call', 'svc_b', 'f2'), run(3, 'handler', 'hnd', 'on_ev'), run(4, 'schedule', 'hnd', 'tick')],
    [
      ev(1, 'svc_a', 'db_read', 'db.T', { access: 'key' }),
      ev(1, 'svc_a', 'publish', 'ev.topic'),
      ev(2, 'svc_b', 'db_write', 'db.T', {}),
      ev(2, 'svc_b', 'db_write', 'db.T', {}),
      ev(3, 'hnd', 'db_write', 'db.T', {}),
      ev(4, 'hnd', 'db_read', 'db.T', { access: 'scan' })
    ],
    declared
  )
  const { classes } = collect([res])
  const layout = buildLayout(canvas, lookup)
  const build = (over = {}) => buildScale({ canvas, layout, lookup, judge: { ...judge, ...over }, raws: classes, hitOf: () => 0, declared })
  return { canvas, judge, build, declared, res }
}

// Intent: JUDGE.md 5.5, a gateway sends a function only to the parts behind it that serve it, and the load on a part is the sum of the functions and
// schedules on it: the database carries both functions' reads and writes, the handler's writes and the schedule's scan
test('one pass routes every function through the canvas together: by function at the gateway, summed at the database', () => {
  const { build } = DESIGN()
  const m = build()
  const view = m.pass(m.base, 1)
  const at = (id) => m.idx.get(id)
  assert.equal(view.inW[at('s1')] + view.inR[at('s1')], 60, 'only f1 goes to the part running svc_a')
  assert.equal(view.inW[at('s2')] + view.inR[at('s2')], 40, 'only f2 goes to the part running svc_b')
  assert.equal(view.inW[at('gw')] + view.inR[at('gw')], 100, 'the gateway sees both')
  // reads: f1's one read each (60) and the schedule's scan, 100 reads every 10 s (10); writes: f2's two (80) and the handler's one per message (60)
  assert.equal(view.inR[at('db')], 60 + 10)
  assert.equal(view.inW[at('db')], 80 + 60)
  // the handler runs once per published message, plus the schedule's own run every 10 s
  assert.equal(view.inW[at('h')], 60)
  assert.equal(view.inR[at('h')], 0.1)
  assert.equal(view.aW[at('h')], 60, 'the handler\'s part of the load is the asynchronous one')
})

// Intent: the traffic comes from the problem (peakRps x share) and scales with the test; a schedule's load does not scale with it
test('a pass at 3 x triples the functions\' and the handlers\' load but not the schedule\'s', () => {
  const { build } = DESIGN()
  const m = build()
  const view = m.pass(m.base, 3)
  const db = m.idx.get('db')
  assert.equal(view.inR[db], 60 * 3 + 10)
  assert.equal(view.inW[db], 80 * 3 + 60 * 3)
})

// Intent: a queue gives each message to one of its consumers (JUDGE.md 3.3), so two handlers on one queue share it, and a handler that nothing consumes
// (its part gone) is a backlog
test('two handlers on one queue share its messages, and a queue with no consumer left is a backlog', () => {
  const { canvas, build, declared } = DESIGN()
  declared.handlers.push({ topic: 'ev', service: 'hnd', fn: 'on_ev2' })
  // a second handler function in the same file, with its own profile
  const res = scenario([run(1, 'call', 'svc_a', 'f1'), run(2, 'call', 'svc_b', 'f2'), run(3, 'handler', 'hnd', 'on_ev'), run(4, 'handler', 'hnd', 'on_ev2')], [
    ev(1, 'svc_a', 'publish', 'ev.topic'), ev(2, 'svc_b', 'db_read', 'db.T', { access: 'key' }), ev(3, 'hnd', 'db_write', 'db.T', {}), ev(4, 'hnd', 'db_write', 'db.T', {})
  ])
  const m = buildScale({ canvas, layout: buildLayout(canvas, lookup), lookup, judge: DESIGN().judge, raws: collect([res]).classes, hitOf: () => 0, declared })
  const view = m.pass(m.base, 1)
  assert.equal(view.inW[m.idx.get('h')], 30 + 30, 'each handler takes half of the 60 messages')
  const gone = m.pass(m.makeVariant([m.idx.get('h')]), 1)
  const handler = m.classes.find((K) => K.kind === 'handler')
  assert.ok(gone.variant.visits[handler.index].noPath.some((x) => x.entry), 'no part is left to run it')
})

// Intent: JUDGE.md 5.5 failure rules: one unit of a reader-provisioned part, the whole part when it has one unit, never a client, a scheduler or an outside service
test('the failure test removes one unit, the whole part when it has one, and never a client or a scheduler', () => {
  const { build } = DESIGN()
  const m = build()
  const view = m.pass(m.base, 1)
  const loss = (id) => m.lossOf(m.idx.get(id), view)
  assert.equal(loss('app'), null, 'a client')
  assert.equal(loss('sch'), null, 'a scheduler')
  assert.equal(loss('gw'), null, 'a proxy has no unit setting')
  assert.deepEqual(loss('s1'), { whole: true }, 'one instance: removed entirely')
  assert.equal(loss('s2').word, 'instance')
  assert.equal(loss('s2').patch.instances, 1)
  assert.equal(loss('db').word, 'replica', 'a database with a replica loses the replica')
  assert.equal(loss('db').patch.replicas, 0)
})

// Intent: a lost unit halves a server's capacity and a removed part takes its function's path away: the two kinds of variant a failure test runs
test('a lost instance leaves the routes and halves the part\'s capacity; a removed part leaves its functions without a path', () => {
  const { build } = DESIGN()
  const m = build()
  const s2 = m.idx.get('s2')
  const full = m.pass(m.base, 1).util[s2]
  const lost = m.pass({ ...m.base, patch: new Map([[s2, m.lossOf(s2, m.pass(m.base, 1)).patch]]) }, 1).util[s2]
  assert.ok(Math.abs(lost - full * 2) < 1e-9)
  const without = m.makeVariant([m.idx.get('s1')])
  const f1 = m.classes.find((K) => K.name === 'f1')
  assert.ok(without.visits[f1.index].noPath.length > 0)
})

// Intent: each_zone removes the parts of a zone, and a canvas with no zone is one zone (so zones cannot be skipped by not drawing them)
test('each_zone: the parts of a zone by the group chain, or the whole design when none is drawn', () => {
  const { canvas, build } = DESIGN()
  assert.deepEqual(build().zones().map((z) => z.id), [null])
  canvas.groups = [{ id: 'g1', kind: 'group' }, { id: 'za', kind: 'zone', label: 'A', parent: 'g1' }]
  canvas.nodes.find((n) => n.id === 's2').parent = 'za'
  const zones = build().zones()
  assert.deepEqual(zones.map((z) => [z.id, z.parts]), [['za', [3]]])
  delete canvas.groups
  canvas.groups = []
  canvas.nodes.find((n) => n.id === 's2').parent = undefined
})

// Intent: a problem's caps clamp the settings, with a hint per clamp, and a managed cap is the ceiling of a managed part
test('settings above the caps are clamped with a hint each, and the stress search finds the breaking point', () => {
  const { canvas, build, judge } = DESIGN()
  canvas.nodes.find((n) => n.id === 's2').props = { instances: 99 }
  const m = build({ caps: { ...judge.caps, instances: 3 } })
  assert.deepEqual(m.hints.map((h) => [h.part, h.setting, h.from, h.to]), [['s2', 'instances', 99, 3]])
  canvas.nodes.find((n) => n.id === 's2').props = { instances: 2 }
  const out = runScaleTests(build(), [{ id: 'hr', kind: 'stress', minHeadroom: 1 }], { mode: 'run', judge })
  assert.equal(out.failure, null)
  assert.ok(out.score.headroom >= 1 && out.score.headroom < 100)
  assert.equal(out.score.firstToBreak.name.length > 0, true)
})

// Intent: JUDGE.md 5.5 limits: a stress test is at most STRESS_RUNS passes, a load test one, a failure test one per removed part; profiles are never rebuilt per pass
test('each scale test stays within its number of passes', () => {
  const { build, judge } = DESIGN()
  const count = (tests) => {
    const m = build()
    let n = 0
    const pass = m.pass
    m.pass = (...a) => { n += 1; return pass(...a) }
    runScaleTests(m, tests, { mode: 'submit', judge })
    return n
  }
  assert.equal(count([{ id: 'l', kind: 'load', scale: 1 }]), 1)
  assert.ok(count([{ id: 's', kind: 'stress', minHeadroom: 1 }]) <= C.STRESS_RUNS)
  // every part on a request path that can lose a unit, plus the one pass that tells which parts are on it
  assert.ok(count([{ id: 'f', kind: 'failure', remove: 'each_part', scale: 1 }]) <= 1 + 5)
})

// Intent: the order and the verdict of the scale tests depend only on each test's kind: load and stress fail as Doesn't Scale, failure as Not Fault Tolerant,
// they run load and stress first (in the file's order), then failure, and every test after the first failure is skipped
test('runScaleTests orders by kind, gives each kind its verdict and skips what follows the first failure', () => {
  const { build, judge } = DESIGN()
  const run = (tests) => runScaleTests(build(), tests, { mode: 'submit', judge })
  const ok = [{ id: 'l1', kind: 'load', scale: 1 }, { id: 's1', kind: 'stress', minHeadroom: 1 }]
  const failing = { id: 'f-bad', kind: 'failure', remove: 'each_part', scale: 1 }

  // a failure test written before a load test still runs after it
  const mixed = run([{ id: 'f-first', kind: 'failure', remove: 'each_part', scale: 1 }, ...ok])
  assert.deepEqual(mixed.tests.map((t) => t.id), ['l1', 's1', 'f-first'])

  // a load that is too heavy: Doesn't Scale, and the tests after it are skipped, whatever their kind
  const heavy = run([{ id: 'l-bad', kind: 'load', scale: 1000 }, ...ok, failing])
  assert.equal(heavy.failure.verdict, "Doesn't Scale")
  assert.deepEqual(heavy.tests.map((t) => [t.id, t.status]), [['l-bad', 'failed'], ['l1', 'skipped'], ['s1', 'skipped'], ['f-bad', 'skipped']])

  // a headroom no design reaches: Doesn't Scale, with the stress test's own name
  const stress = run([{ id: 's-bad', kind: 'stress', minHeadroom: 1e6 }, failing])
  assert.equal(stress.failure.verdict, "Doesn't Scale")
  assert.deepEqual(stress.failure.failed, { id: 's-bad', title: 's-bad', hidden: false, group: 'problem' })
  assert.equal(stress.tests[1].status, 'skipped')

  // a part lost at a load the design only just carries: Not Fault Tolerant, and the load and stress tests before it passed
  const lost = run([...ok, { id: 'f-bad', kind: 'failure', remove: 'each_part', scale: 90 }])
  assert.equal(lost.failure.verdict, 'Not Fault Tolerant')
  assert.deepEqual(lost.tests.map((t) => [t.id, t.status]), [['l1', 'passed'], ['s1', 'passed'], ['f-bad', 'failed']])
})
