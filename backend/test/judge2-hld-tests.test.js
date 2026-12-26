// tests: the test layer of the HLD judge (backend/judge2/hld/tests): the parameter checker, generic.yaml, the plan builder (settings,
// skips, problem-specific rows, Run against Submit), and each test kind (load, headroom, hot_key, burst, growth, unit_down, zone_down,
// chaos, backlog) on hand-made drawings of the tiny problem (1,000 requests a second: 900 reads, 100 writes; hit ratio 0.8).
// Why: a kind turns a scenario and a few numbers into a pass or a fail, so a wrong scenario or a wrong threshold changes a reader's
// verdict without any engine test noticing. Each kind has a passing and a failing drawing, so it is shown to tell them apart.
const { test } = require('node:test')
const assert = require('node:assert')
const YAML = require('yaml')
const { prepareProblem, judgeDesign } = require('../judge2/hld')
const { buildTestPlan } = require('../judge2/hld/tests/plan')
const { checkParams } = require('../judge2/hld/tests/params')
const { KINDS } = require('../judge2/hld/tests/registry')
const { parseYaml, loadProblemSpec } = require('../judge2/hld/load')
const { HldLoadError } = require('../judge2/hld/load')
const { tinyProblem, tinyHld, client, server, part, arrows, memoryStore, store, BOTH } = require('./judge2-hld-kit')

// Why a helper: a whole tiny problem as files, with the changes a test wants made to problem.yaml, hld.yaml and the two rows files
async function prep({ mutate, visible = [], hidden = [], mode = 'submit' } = {}) {
  const p = tinyProblem()
  const h = tinyHld()
  if (mutate) mutate(p, h)
  const files = { 'tiny/problem.yaml': YAML.stringify(p), 'tiny/hld/hld.yaml': YAML.stringify(h), 'tiny/hld/tests.visible.yaml': YAML.stringify(visible), 'tiny/hld/tests.hidden.yaml': YAML.stringify(hidden) }
  return prepareProblem({ problem: 'tiny', store: memoryStore(files), mode })
}
const byId = (r, id) => r.tests.find((t) => t.id === id)
const statusOf = (r) => Object.fromEntries(r.tests.map((t) => [t.id, t.status]))

// Why this drawing: roomy in every part (two zones of 8 copies = 3,200 requests a second for 1,000 asked, two-node balancer and cache, SQL
// with 2 replicas), so every generic test passes and a test below breaks exactly one thing.
const roomy = (o = {}) => ({
  parts: [
    client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 2 }),
    server('srvA', o.copies ?? 8, BOTH, o.zoneA ?? 'zone-a'), server('srvB', o.copies ?? 8, BOTH, o.zoneB ?? 'zone-b'),
    ...(o.noCache ? [] : [part('cache', 'cache', { nodes: o.cacheNodes ?? 2 })]),
    o.store ?? part('db', 'sql-database', { replicas: 2 }),
  ],
  arrows: arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srvA'], ['lb', 'srvB'], ...(o.noCache ? [] : [['srvA', 'cache'], ['srvB', 'cache']]), ['srvA', (o.store ?? { id: 'db' }).id], ['srvB', (o.store ?? { id: 'db' }).id]),
})

// ---------- the parameter checker ----------

// Intent: a bad setting is named by its field and the reason, every problem at once, and defaults are filled in
test('params: unknown, missing, and wrong settings are all reported together, and defaults are filled in', () => {
  const schema = {
    n: { type: 'number', exclusiveMin: 0, default: 1 },
    must: { type: 'number', required: true },
    flag: { type: 'boolean', default: true },
    list: { type: 'list', of: ['a', 'b'], default: ['a'] },
    ep: { type: 'endpoint' },
    obj: { type: 'object', fields: { x: { type: 'number', min: 0, default: 5 } } },
  }
  const ctx = { endpointKeys: ['GET /a'] }
  const ok = checkParams(schema, { must: 3, obj: {} }, ctx)
  assert.deepStrictEqual(ok.problems, [])
  assert.deepStrictEqual(ok.value, { n: 1, must: 3, flag: true, list: ['a'], obj: { x: 5 } })
  const bad = checkParams(schema, { n: 0, flag: 'yes', list: ['c'], ep: 'GET /zz', obj: { x: -1 }, typo: 1 }, ctx)
  const where = bad.problems.map((p) => p.where).sort()
  assert.deepStrictEqual(where, ['params.ep', 'params.flag', 'params.list[0]', 'params.must', 'params.n', 'params.obj.x', 'params.typo'])
})

// ---------- the registry and generic.yaml ----------

// Intent: the nine generic kinds and the four rule kinds are all filed by their own id, each with params and a run function
test('the registry holds the nine test kinds and the four requirement-rule kinds', () => {
  assert.deepStrictEqual(Object.keys(KINDS).sort(), ['atomic_write', 'backlog', 'burst', 'chaos', 'durable_async', 'durable_write', 'fanout_within', 'growth', 'headroom', 'hot_key', 'load', 'unit_down', 'zone_down'])
  for (const [k, kind] of Object.entries(KINDS)) assert.ok(kind.id === k && typeof kind.run === 'function' && typeof kind.paramsSchema === 'object', k)
})

// Intent: generic.yaml has H-G06 to H-G17 once each, with a reason, a stage the verdict table knows, and parameters that its own kind accepts
test('generic.yaml: H-G06 to H-G17 once each, every row valid for its kind', async () => {
  const doc = parseYaml(await store.readJudgeText('tests/generic.yaml'), 'generic.yaml')
  assert.deepStrictEqual(doc.tests.map((t) => t.id), Array.from({ length: 12 }, (_, i) => `H-G${String(i + 6).padStart(2, '0')}`))
  const spec = await loadProblemSpec(store, 'url-shortener')
  // buildTestPlan throws on any bad row, so building it proves every row is valid
  const plan = buildTestPlan({ spec, generic: doc, mode: 'submit' })
  assert.strictEqual(plan.filter((e) => e.layer === 'generic').length, 6 + 12) // six shape rules: H-G01 to H-G05 and H-G18
  assert.deepStrictEqual(doc.tests.filter((t) => t.shown === 'hidden').map((t) => t.id), ['H-G08', 'H-G10', 'H-G13', 'H-G15', 'H-G16'])
  for (const t of doc.tests) assert.ok(t.why.length > 10 && t.title, t.id)
})

// ---------- the plan ----------

// Intent: Run gets the visible tests only and Submit gets all; a hidden test is neither read nor listed in Run
test('the plan: Run lists the visible tests only, Submit lists all', async () => {
  const run = await prep({ mode: 'run' })
  const sub = await prep({ mode: 'submit' })
  assert.ok(run.plan.every((e) => e.shown === 'visible'))
  assert.strictEqual(sub.plan.length - run.plan.length, 5)
  assert.deepStrictEqual(sub.plan.filter((e) => e.shown === 'hidden').map((e) => e.id).sort(), ['H-G08', 'H-G10', 'H-G13', 'H-G15', 'H-G16'])
})

// Intent: tests come out in stage order (the order of the verdict table), and within a stage in definition order
test('the plan: entries are in stage order', async () => {
  const order = ['shape', 'load', 'rush', 'headroom', 'one_down', 'zone_down', 'chaos']
  const { plan } = await prep()
  const idx = plan.map((e) => order.indexOf(e.stage))
  assert.deepStrictEqual(idx, [...idx].sort((a, b) => a - b))
  assert.deepStrictEqual(plan.slice(0, 5).map((e) => e.id), ['H-G01', 'H-G02', 'H-G03', 'H-G04', 'H-G05'])
})

// Intent: the plan's example (22 section 7): a problem sets rush hour to 5 x in hld.yaml, and the number reaches the test
test('the plan: a generic setting from hld.yaml changes the number, and a nested one (the slow factor) is found', async () => {
  const p = await prep({ mutate: (_, h) => { h.generic = { 'H-G08': { why: 'match day is 5 x', settings: { multiplier: 5 } }, 'H-G15': { why: 'a slower disk', settings: { factor: 8 } } } } })
  assert.strictEqual(p.plan.find((e) => e.id === 'H-G08').params.multiplier, 5)
  assert.strictEqual(p.plan.find((e) => e.id === 'H-G15').params.fault.factor, 8)
})

// Intent: a skip is a skip with the problem's reason in the result, never a pass; and a skipped test cannot fail a design
test('the plan: a skipped generic test gives a skip result that carries the reason', async () => {
  const p = await prep({ mutate: (_, h) => { h.generic = { 'H-G10': { why: 'no key is popular here', skip: true } } } })
  const r = judgeDesign(p, roomy())
  assert.strictEqual(byId(r, 'H-G10').status, 'skip')
  assert.match(byId(r, 'H-G10').summary, /no key is popular here/)
})

// Intent: parameters are checked when the problem loads: a typo, an unknown id, an unknown kind, a duplicate id and a bad row each
// fail the load with the field named, and all of them are listed
test('the plan: bad settings and bad rows fail the load, naming every field', async () => {
  const bad = { id: 'H-S-t-01', title: 'x', why: 'y', kind: 'hot_key', load: { share: 2 }, expect: { recover_within_s: 3 }, catches: ['wrong/z'] }
  await assert.rejects(
    prep({
      mutate: (_, h) => { h.generic = { 'H-G08': { why: 'w', settings: { multipler: 5 } }, 'H-G99': { why: 'w', skip: true } } },
      visible: [bad, { id: 'H-S-t-01', title: 't', why: 'w', kind: 'nope', load: { x: 1 }, catches: ['wrong/z'] }],
    }),
    (e) => {
      assert.ok(e instanceof HldLoadError && e.code === 'invalid_tests')
      const where = e.problems.map((p) => p.where).join('\n')
      for (const w of ['hld.yaml generic.H-G08.settings.multipler', 'hld.yaml generic.H-G99', 'tests.visible.yaml[0].params.share', 'tests.visible.yaml[0].params.recover_within_s', 'tests.visible.yaml[1].id', 'tests.visible.yaml[1].kind']) assert.ok(where.includes(w), w)
      return true
    },
  )
})

// Intent: a problem-specific row spreads one test over load, fault, rule and expect; the plan merges them for the kind and takes the
// stage from on_fail (or the kind's default), and a retired row is never run
test('the plan: a problem row is flattened, takes its stage from on_fail, and a retired row is dropped', async () => {
  const rows = [
    { id: 'H-S-t-01', title: 'viral', why: 'w', kind: 'hot_key', load: { share: 0.3, multiplier: 3 }, expect: { max_busy: 1 }, catches: ['wrong/a'] },
    { id: 'H-S-t-02', title: 'durable', why: 'w', kind: 'durable_write', rule: { name: 'durable_write', endpoint: 'POST /items' }, expect: { rule_holds: true }, on_fail: 'not_fault_tolerant', catches: ['wrong/a'] },
    { id: 'H-S-t-03', title: 'atomic', why: 'w', kind: 'atomic_write', rule: { name: 'atomic_write' }, expect: { rule_holds: true }, catches: ['wrong/a'] },
    { id: 'H-S-t-04', title: 'old', why: 'w', kind: 'hot_key', load: { share: 0.3 }, catches: ['wrong/a'], retired: '2026-12-21' },
  ]
  const { plan } = await prep({ visible: rows })
  const e = (id) => plan.find((x) => x.id === id)
  assert.deepStrictEqual([e('H-S-t-01').params.share, e('H-S-t-01').params.multiplier, e('H-S-t-01').params.max_busy], [0.3, 3, 1])
  assert.deepStrictEqual([e('H-S-t-01').stage, e('H-S-t-02').stage, e('H-S-t-03').stage], ['headroom', 'chaos', 'shape'])
  assert.strictEqual(e('H-S-t-04'), undefined)
  // a rule row whose rule name differs from its kind is a mistake
  await assert.rejects(prep({ visible: [{ ...rows[1], rule: { name: 'atomic_write' } }] }), /does not match kind/)
})

// Intent: hidden rows are read only on Submit; in Run a row in the hidden file is not even loaded
test('the plan: a hidden row exists on Submit and is absent in Run', async () => {
  const hidden = [{ id: 'H-S-t-09', title: 'secret', why: 'w', kind: 'hot_key', load: { share: 0.3 }, catches: ['wrong/a'] }]
  assert.ok((await prep({ hidden, mode: 'submit' })).plan.some((e) => e.id === 'H-S-t-09' && e.shown === 'hidden'))
  assert.ok(!(await prep({ hidden, mode: 'run' })).plan.some((e) => e.id === 'H-S-t-09'))
})

// ---------- load (H-G06, H-G07, H-G08) ----------

// Intent: the roomy drawing passes every generic test; it is the control all the failing drawings below are compared with
test('a roomy drawing passes every generic test of the tiny problem (H-G17 is skipped: no queue)', async () => {
  const r = judgeDesign(await prep(), roomy())
  const s = statusOf(r)
  assert.strictEqual(s['H-G17'], 'skip')
  assert.deepStrictEqual(Object.entries(s).filter(([, v]) => v === 'fail'), [])
  assert.strictEqual(r.verdict, 'design_accepted')
})

// Intent: load: 4 server copies (800 a second) against 1,000 asked fail the peak (H-G06) and the speed target (H-G07, errors count),
// and rush hour (3 x) fails too; the reason names the busiest part and the visible one has numbers
test('load: too few servers fail H-G06, H-G07 and H-G08, naming the server', async () => {
  const r = judgeDesign(await prep(), roomy({ copies: 2 }))
  for (const id of ['H-G06', 'H-G07', 'H-G08']) assert.strictEqual(byId(r, id).status, 'fail', id)
  assert.match(byId(r, 'H-G06').summary, /Busiest part: srv[AB], over 100 %/)
  assert.match(byId(r, 'H-G06').details.text, /% busy/)
  assert.strictEqual(r.verdict, 'doesnt_scale')
  assert.strictEqual(r.stage, 'load')
})

// Intent: rush hour only fails at 3 x: 6 copies in two groups are 2,400 a second, enough for the peak (1,000), not for 3,000
test('load: a design that holds the peak but not 3 x fails only rush hour, and that is a hidden test', async () => {
  const r = judgeDesign(await prep(), roomy({ copies: 3 }))
  assert.strictEqual(byId(r, 'H-G06').status, 'pass')
  assert.strictEqual(byId(r, 'H-G08').status, 'fail')
  assert.strictEqual(byId(r, 'H-G08').details, null)
  assert.strictEqual(r.stage, 'rush')
})

// ---------- headroom (H-G09) ----------

// Intent: headroom: by hand, 3 + 3 copies do 1,200 requests a second against 1,000 asked, so something breaks near 1.2 x, below the 2 x required
test('headroom: a design that breaks below 2 x fails and names the part and the multiple', async () => {
  const r = judgeDesign(await prep(), roomy({ copies: 3 }))
  const h = byId(r, 'H-G09')
  assert.strictEqual(h.status, 'fail')
  assert.ok(h.details.data.breakingMultiplier < 2 && h.details.data.part)
  assert.match(h.details.text, /must hold at least 2 x/)
  assert.strictEqual(byId(judgeDesign(await prep(), roomy()), 'H-G09').details.data.required, 2)
})

// ---------- hot_key (H-G10 and rows) ----------

const KV = (shards) => part('kv', 'key-value-store', { shards })

// Intent: a hot key lands on one partition: half the reads of a 10 x surge on one key melt that partition, while a cache in front
// answers the hot key and the partition sees almost none of it
test('hot_key: a popular key melts one partition, and a cache in front absorbs it', async () => {
  const row = { id: 'H-S-t-01', title: 'Viral', why: 'w', kind: 'hot_key', load: { share: 0.5, multiplier: 10 }, expect: { p99_within_target: false }, catches: ['wrong/a'] }
  const p = await prep({ visible: [row], mutate: (pr) => { pr.caps.copies = 100 } })
  const noCache = judgeDesign(p, roomy({ store: KV(4), noCache: true, copies: 50 }))
  assert.strictEqual(byId(noCache, 'H-S-t-01').status, 'fail')
  assert.match(byId(noCache, 'H-S-t-01').summary, /Busiest part: kv, over 100 %/)
  const cached = judgeDesign(p, roomy({ store: KV(4), copies: 50 }))
  assert.strictEqual(byId(cached, 'H-S-t-01').status, 'pass')
})

// Intent: the generic H-G10 has no endpoint; it uses the biggest endpoint by traffic (the reads), and its share is the one in generic.yaml
test('hot_key: the generic test picks the biggest endpoint when none is named', async () => {
  const p = await prep({ mutate: (_, h) => { h.generic = { 'H-G10': { why: 'a harsh skew', settings: { share: 0.99, multiplier: 10 } } } } })
  const r = judgeDesign(p, roomy({ store: KV(1), noCache: true, copies: 8 }))
  assert.strictEqual(byId(r, 'H-G10').status, 'fail')
  assert.strictEqual(byId(r, 'H-G10').details, null)
  assert.match(byId(r, 'H-G10').summary, /^Hot key: failed\. Busiest part: /)
})

// ---------- burst ----------

// Intent: burst: 100 writes a second times 50 is 5,000 against a database that does 1,000, so errors stay high and the test fails; times 2 passes.
// The burst names one endpoint, so the reads are not raised (the timeline engine's per-endpoint burst)
test('burst: a surge of one endpoint beyond its store fails, and a small surge passes', async () => {
  const row = (m) => ({ id: 'H-S-t-05', title: 'Sale', why: 'w', kind: 'burst', load: { endpoint: 'POST /items', multiplier: m, start_s: 5, duration_s: 20 }, catches: ['wrong/a'] })
  const big = judgeDesign(await prep({ visible: [row(50)] }), roomy())
  assert.strictEqual(byId(big, 'H-S-t-05').status, 'fail')
  assert.match(byId(big, 'H-S-t-05').summary, /POST \/items: errors did not recover in time/)
  assert.strictEqual(byId(judgeDesign(await prep({ visible: [row(2)] }), roomy()), 'H-S-t-05').status, 'pass')
})

// ---------- growth (H-G11) ----------

// Intent: data growth: a SQL instance holds 32 TiB; 10^12 records of 100 bytes is 100 TB after the horizon, so SQL fails and a key-value
// table (no documented ceiling) passes; the tiny problem's own small data passes
test('growth: data past the SQL ceiling fails, a key-value table has no ceiling, small data fits', async () => {
  const big = await prep({ mutate: (p) => { p.data.entities[0].initial_records = 1e12 } })
  const sql = judgeDesign(big, roomy())
  assert.strictEqual(byId(sql, 'H-G11').status, 'fail')
  assert.match(byId(sql, 'H-G11').summary, /does not fit db/)
  assert.strictEqual(byId(judgeDesign(big, roomy({ store: KV(2) })), 'H-G11').status, 'pass')
  assert.strictEqual(byId(judgeDesign(await prep(), roomy()), 'H-G11').status, 'pass')
})

// Intent: an object store keeps the data too (21 section 13, row 74), so it is sized (no ceiling) and not reported as "no store"
test('growth: an object store has no documented ceiling and counts as the store', async () => {
  assert.strictEqual(byId(judgeDesign(await prep(), roomy({ store: part('obj', 'object-storage', {}) })), 'H-G11').status, 'pass')
})

// Intent: a drawing with no store has nothing to size, so growth is a skip and not a pass
test('growth: a drawing with no store skips', async () => {
  const d = { parts: [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer'), server('s', 8)], arrows: arrows(['u', 'lb'], ['a', 'lb'], ['lb', 's']) }
  assert.strictEqual(byId(judgeDesign(await prep(), d), 'H-G11').status, 'skip')
})

// ---------- unit_down (H-G12) ----------

// Intent: one unit down: a database with no replica is gone when its one unit is lost, and every weak part is named; roomy has none
test('unit_down: a single database and a single balancer node are both named as weak parts', async () => {
  const d = roomy({ store: part('db', 'sql-database', { replicas: 0 }) })
  d.parts.find((x) => x.id === 'lb').sizes = { nodes: 1 }
  const r = judgeDesign(await prep(), { ...d, parts: d.parts })
  const t = byId(r, 'H-G12')
  assert.strictEqual(t.status, 'fail')
  assert.deepStrictEqual(t.details.data.weak.map((w) => w.part), ['lb', 'db'])
  assert.strictEqual(t.details.data.weak.every((w) => w.wholePart), true)
  assert.strictEqual(r.verdict, 'not_fault_tolerant')
})

// ---------- zone_down (H-G13) ----------

// Intent: zone down: everything in one zone is gone when it is lost; the zones that hold no part are not tried, so a drawing with
// regional parts and servers in one zone fails, while two zones of servers pass
test('zone_down: servers in one zone fail it, in two zones pass, and a drawing with no zones passes', async () => {
  const one = judgeDesign(await prep(), roomy({ zoneB: 'zone-a' }))
  assert.strictEqual(byId(one, 'H-G13').status, 'fail')
  assert.strictEqual(byId(one, 'H-G13').details, null)
  assert.match(byId(one, 'H-G13').summary, /^One zone down: failed\. Losing zone-a breaks the design/)
  const two = judgeDesign(await prep(), roomy())
  assert.strictEqual(byId(two, 'H-G13').status, 'pass')
  const none = judgeDesign(await prep(), roomy({ zoneA: null, zoneB: null }))
  assert.strictEqual(byId(none, 'H-G13').status, 'pass')
})

// ---------- chaos (H-G14, H-G15, H-G16) ----------

// Intent: a part dies: the busiest store loses its primary at 10 s; with a replica to promote the creates are down 30 s, exactly the
// limit (30 s), which passes; with no replica the store never comes back and the test fails
test('chaos: H-G14 passes when a replica can be promoted in time and fails when there is none', async () => {
  assert.strictEqual(byId(judgeDesign(await prep(), roomy()), 'H-G14').status, 'pass')
  const alone = judgeDesign(await prep(), roomy({ store: part('db', 'sql-database', { replicas: 0 }) }))
  assert.strictEqual(byId(alone, 'H-G14').status, 'fail')
  assert.match(byId(alone, 'H-G14').summary, /errors did not recover in time/)
  // a problem that allows only 29 s fails the same drawing: "within the limit" is a real limit
  const strict = await prep({ mutate: (p) => { p.targets.recover_within_s = 29 } })
  assert.strictEqual(byId(judgeDesign(strict, roomy()), 'H-G14').status, 'fail')
})

// Why a read-heavy tiny problem: reads are 99 % of the traffic and the store's reads are its limit, with 10^10 records so a flushed cache
// takes minutes to refill (the tiny problem's own 10^4 records refill in a second, which would hide the flush). By hand, with the cache
// absorbing 80 % of reads, a store node (reads and writes on the one machine) is 18 % busy at 6,000 a second and 60 % at 20,000:
// 5 x slower (H-G15) is 89 % and 298 %; with every read missing (H-G16) it is 65 % and 218 %.
const readHeavy = (peak) => (p) => {
  p.traffic.peak_rps = peak
  p.caps = { copies: 800, replicas: 5, nodes: 100, shards: 40 }
  p.endpoints[0].traffic_share = 0.99
  p.endpoints[1].traffic_share = 0.01
  p.data.entities[0].initial_records = 1e10
}
const readHeavyDesign = () => ({
  parts: [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 50 }), server('srvA', 400, BOTH, 'zone-a'), server('srvB', 400, BOTH, 'zone-b'), part('cache', 'cache', { nodes: 20 }), part('db', 'sql-database', { replicas: 1 })],
  arrows: arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srvA'], ['lb', 'srvB'], ['srvA', 'cache'], ['srvB', 'cache'], ['srvA', 'db'], ['srvB', 'db']),
})

// Intent: slow database: the busiest store 5 x slower for the whole minute; a store with spare room rides it out, one without does not
test('chaos: H-G15 fails a store that cannot run 5 x slower, and passes one with room', async () => {
  const ok = judgeDesign(await prep({ mutate: readHeavy(6000) }), readHeavyDesign())
  assert.strictEqual(byId(ok, 'H-G15').status, 'pass')
  const bad = judgeDesign(await prep({ mutate: readHeavy(20000) }), readHeavyDesign())
  assert.strictEqual(byId(bad, 'H-G15').status, 'fail')
  assert.strictEqual(byId(bad, 'H-G15').details, null)
  assert.strictEqual(byId(bad, 'H-G06').status, 'pass') // fine at the peak: only the fault breaks it
})

// Intent: a cache emptied at the peak: every read goes to the store for minutes; the store must take 5 x the misses or recover in time
test('chaos: H-G16 fails when the store behind the cache cannot take the misses, and passes when it can', async () => {
  const bad = judgeDesign(await prep({ mutate: readHeavy(20000) }), readHeavyDesign())
  assert.strictEqual(byId(bad, 'H-G16').status, 'fail')
  assert.strictEqual(byId(bad, 'H-G06').status, 'pass')
  assert.strictEqual(byId(judgeDesign(await prep({ mutate: readHeavy(6000) }), readHeavyDesign()), 'H-G16').status, 'pass')
})

// Intent: a target that the drawing has no part for is a skip, not a pass (no cache means nothing to empty is handled by the fault; no db role means skip)
test('chaos: a fault aimed at a role the drawing does not have is a skip', async () => {
  const row = { id: 'H-S-t-06', title: 'Kill search', why: 'w', kind: 'chaos', fault: { type: 'kill', target: 'busiest_search', at_s: 10 }, catches: ['wrong/a'] }
  assert.strictEqual(byId(judgeDesign(await prep({ visible: [row] }), roomy()), 'H-S-t-06').status, 'skip')
  await assert.rejects(prep({ visible: [{ ...row, fault: { type: 'slow', target: 'busiest_db' } }] }), /needs a factor/)
  await assert.rejects(prep({ visible: [{ ...row, fault: { type: 'kill' } }] }), /needs a target/)
})

// ---------- backlog (H-G17) ----------

// Why a queue problem: reads 80 %, writes 20 % (200 a second); a write puts one message in a queue (300 messages a second) that a
// worker reads. A 3 x burst asks 600 a second for 10 s, so the queue fills to its 2 s of work and drains at 100 a second after.
const queueProblem = (limit) => (p, h) => {
  p.endpoints[0].traffic_share = 0.8
  p.endpoints[1].traffic_share = 0.2
  p.caps.copies = 30
  p.targets.queue_drain_within_s = limit
  h.costs['POST /items'].push({ role: 'queue', op: 'send', count: 1 }, { role: 'worker', op: 'process', count: 1, later: true })
}
const withQueue = () => ({
  parts: [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 2 }), server('s1', 8, BOTH, 'zone-a'), server('s2', 8, BOTH, 'zone-b'), part('db', 'sql-database', { replicas: 2 }), part('q', 'queue'), part('w', 'worker', { copies: 8 })],
  arrows: arrows(['u', 'lb'], ['a', 'lb'], ['lb', 's1'], ['lb', 's2'], ['s1', 'db'], ['s2', 'db'], ['s1', 'q'], ['s2', 'q'], ['q', 'w']),
})

// Intent: a queue that empties within the limit passes; the same drawing fails when the limit is shorter than the time it needs.
// Why three workers behind a stream of three shards: they take 300 a second while the burst brings 600, so work waits, and the
// stream takes it all, so nothing is refused
const slowReaders = () => {
  const d = withQueue()
  d.parts = d.parts.map((x) => (x.id === 'q' ? part('q', 'event-stream', { shards: 3 }) : x.id === 'w' ? part('w', 'worker', { copies: 3 }) : x))
  return d
}
test('backlog: the queue drains within a long limit and not within a short one', async () => {
  assert.strictEqual(byId(judgeDesign(await prep({ mutate: queueProblem(40) }), slowReaders()), 'H-G17').status, 'pass')
  const short = judgeDesign(await prep({ mutate: queueProblem(10) }), slowReaders())
  assert.strictEqual(byId(short, 'H-G17').status, 'fail')
  assert.match(byId(short, 'H-G17').summary, /did not drain in time/)
})

// Intent: an overloaded drawing has nothing waiting only because it turns requests away, so it must fail, with a queue or without
// one: here one queue takes about 333 messages a second and the burst sends 600
test('backlog: a drawing that refuses requests during the burst fails, however little is left waiting', async () => {
  const over = byId(judgeDesign(await prep({ mutate: queueProblem(30) }), withQueue()), 'H-G17')
  assert.strictEqual(over.status, 'fail')
  assert.match(over.details.text, /errors peaked/)
  // no queue at all, and servers that cannot take the burst
  const none = { ...withQueue() }
  none.parts = none.parts.filter((x) => !['q', 'w'].includes(x.id)).map((x) => (x.role === 'server' || x.kind === 'server' ? server(x.id, 1, BOTH, x.zone) : x))
  none.arrows = none.arrows.filter((a) => !['q', 'w'].includes(a.from) && !['q', 'w'].includes(a.to))
  const bare = byId(judgeDesign(await prep({ mutate: queueProblem(30) }), none), 'H-G17')
  assert.strictEqual(bare.status, 'fail')
  assert.match(bare.details.text, /errors peaked/)
})

// Intent: a queue with a reader but too few workers, and one that the shape rule H-G04 already refused, are different problems
test('backlog: it is skipped for a problem with no queue and for a drawing that fails the shape rules', async () => {
  assert.strictEqual(byId(judgeDesign(await prep(), roomy()), 'H-G17').status, 'skip')
  const d = withQueue()
  d.arrows = d.arrows.filter((a) => a.from !== 'q')
  const r = judgeDesign(await prep({ mutate: queueProblem(30) }), d)
  assert.strictEqual(byId(r, 'H-G04').status, 'fail')
  assert.strictEqual(byId(r, 'H-G17').status, 'skip')
  assert.match(byId(r, 'H-G17').summary, /fix the Design Errors first/)
})

// ---------- rule kinds ----------

// Intent: a rule row that finds a fault fails with the endpoint named; a rule asked about an endpoint nobody serves is a skip
test('rule kinds: a failing rule row names the endpoint, and an unserved endpoint is a skip, not a pass', async () => {
  const rows = [{ id: 'H-S-t-02', title: 'Durable', why: 'w', kind: 'durable_write', rule: { name: 'durable_write', endpoint: 'POST /items' }, expect: { rule_holds: true }, on_fail: 'not_fault_tolerant', catches: ['wrong/a'] }]
  const p = await prep({ visible: rows })
  assert.strictEqual(byId(judgeDesign(p, roomy()), 'H-S-t-02').status, 'pass')
  const zoned = judgeDesign(p, roomy({ store: part('db', 'sql-database', { replicas: 2 }, 'zone-a') }))
  assert.strictEqual(byId(zoned, 'H-S-t-02').status, 'fail')
  assert.match(byId(zoned, 'H-S-t-02').details.text, /keeps its writes only in zone-a/)
  const unserved = roomy()
  for (const part of unserved.parts) if (part.serves) part.serves = ['GET /items/{id}']
  assert.strictEqual(byId(judgeDesign(p, unserved), 'H-S-t-02').status, 'skip')
})

// ---------- one-unit managed kinds under unit_down / zone_down (finding 1 of issue 143) ----------

// Intent: a queue is one managed service per Region (units_from one), so "lose one unit" would be "lose the whole queue" and no
// design with a queue could ever pass H-G12 or H-G13. The queue is skipped with a note, and the rest is still tried.
test('unit_down and zone_down: a regional one-unit queue is skipped with a note, not failed', async () => {
  const r = judgeDesign(await prep({ mutate: queueProblem(30) }), withQueue())
  const one = byId(r, 'H-G12')
  assert.strictEqual(one.status, 'pass', JSON.stringify(one))
  assert.deepStrictEqual(one.details.data.tested.includes('q'), false)
  assert.deepStrictEqual(one.details.data.skipped.map((s) => s.part), ['q'])
  assert.match(one.details.data.skipped[0].note, /one managed service/)
  assert.strictEqual(byId(r, 'H-G13').status, 'pass', JSON.stringify(byId(r, 'H-G13')))
  // the skip is only for the managed regional one: a lone database is still named as a weak part
  const weak = withQueue()
  weak.parts = weak.parts.map((x) => (x.id === 'db' ? part('db', 'sql-database', { replicas: 0 }) : x))
  const w = byId(judgeDesign(await prep({ mutate: queueProblem(30) }), weak), 'H-G12')
  assert.strictEqual(w.status, 'fail')
  assert.deepStrictEqual(w.details.data.weak.map((x) => x.part), ['db'])
})

// ---------- chaos target must be a part the engine knows (finding 2 of issue 143) ----------

// Intent: a row that names a client (on the drawing, but it does no work, so the engine has no part for it) must be a skip like
// "the drawing has no such part", not a RangeError out of the judge (which was a 500 on Submit); a real part id still runs
test('chaos: a fault aimed at a client or any part the engine does not model is a skip, not an exception', async () => {
  const row = (target) => ({ id: 'H-S-t-07', title: 'Kill a part', why: 'w', kind: 'chaos', fault: { type: 'kill', target, at_s: 10 }, catches: ['wrong/a'] })
  const p = await prep({ visible: [row('u')] })
  const r = judgeDesign(p, roomy())
  assert.strictEqual(byId(r, 'H-S-t-07').status, 'skip')
  assert.match(byId(r, 'H-S-t-07').summary, /no part "u" to try this on/)
  assert.notStrictEqual(byId(judgeDesign(await prep({ visible: [row('srvA')] }), roomy()), 'H-S-t-07').status, 'skip')
})

// ---------- vendor kinds (finding 3 of issue 143) ----------

// Intent: a vendor component such as aws.rds stands for its generic block (components.json `block`), so a drawing that uses it is
// judged exactly like the one with the block (sql-database), not refused as an unknown component (Design Error H-G00). The map
// comes through the store, so judgeHld (Submit and Run) gets it without the caller passing anything.
test('judgeHld: a vendor kind (aws.rds) is judged as its block, and an unknown vendor id is still refused', async () => {
  const { judgeHld } = require('../judge2/hld')
  const files = { 'tiny/problem.yaml': YAML.stringify(tinyProblem()), 'tiny/hld/hld.yaml': YAML.stringify(tinyHld()), 'tiny/hld/tests.visible.yaml': '[]', 'tiny/hld/tests.hidden.yaml': '[]' }
  const judge = (doc) => judgeHld({ problem: 'tiny', design: doc, store: memoryStore(files), mode: 'submit' })
  const block = await judge(roomy())
  const vendor = await judge(roomy({ store: part('db', 'aws.rds', { replicas: 2 }) }))
  assert.strictEqual(block.designErrors.length, 0)
  assert.deepStrictEqual(vendor.designErrors, [])
  assert.strictEqual(vendor.verdict, block.verdict)
  assert.deepStrictEqual(vendor.tests.map((t) => [t.id, t.status]), block.tests.map((t) => [t.id, t.status]))
  const unknown = await judge(roomy({ store: part('db', 'aws.no-such-thing', { replicas: 2 }) }))
  assert.strictEqual(unknown.verdict, 'design_error')
})

// ---------- work done later (cost rows with `later`) ----------

// Why this problem: a create (100 a second) is accepted by a queue (333 messages a second); a worker (100 a second a copy)
// writes it to the database afterwards, so every figure below can be checked by head
const laterProblem = (more) => (p, h) => {
  p.targets.queue_drain_within_s = 30
  p.caps.copies = 30
  h.costs['POST /items'] = [
    { role: 'server', op: 'handle', count: 1 },
    { role: 'queue', op: 'send', count: 1 },
    { role: 'worker', or: ['function'], op: 'process', count: 1, later: true },
    { role: 'db', op: 'write', count: 1, later: true },
  ]
  more?.(p, h)
}
// Why options: each test breaks one thing: the number of workers, the reader's kind, the arrow's direction, or the reader's store
const laterDrawing = ({ workers = 2, reader = 'worker', backwards = false, noDb = false } = {}) => ({
  parts: [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 2 }), server('s1', 8, BOTH, 'zone-a'), server('s2', 8, BOTH, 'zone-b'), part('db', 'sql-database', { replicas: 2 }), part('q', 'queue'), part('w', reader, { copies: workers })],
  arrows: arrows(['u', 'lb'], ['a', 'lb'], ['lb', 's1'], ['lb', 's2'], ['s1', 'db'], ['s2', 'db'], ['s1', 'q'], ['s2', 'q'], backwards ? ['w', 'q'] : ['q', 'w'], ...(noDb ? [] : [['w', 'db']])),
})
const POST_KEY = 'POST /items'
// Why through the judge's own context: the same design graph, costs and engine a reader's drawing gets
const { makeContext } = require('../judge2/hld/tests/context')
const { buildDesignGraph } = require('../judge2/hld/load')
const { capacity } = require('./judge2-hld-kit')
async function contextOf(drawing, mutate = laterProblem()) {
  const prepared = await prep({ mutate })
  return makeContext({ spec: prepared.spec, design: buildDesignGraph(drawing, capacity), capacity })
}
const sumOf = (series) => series.reduce((a, b) => a + b, 0)
const lastOf = (series) => series[series.length - 1]
const series = (report, id) => report.parts.find((p) => p.id === id)
const posts = (report) => report.endpoints.find((e) => e.key === POST_KEY)
const burst = (multiplier, forS = 10) => ({ burst: { at: 5, forS, multiplier, endpoint: POST_KEY } })

// Intent: the row lands on the reader (worker or function, either arrow direction) and the write on what the reader calls; the
// server's own database gets no write of its own
test('later rows: they land behind the queue, for both arrow directions and for a function as the reader', async () => {
  for (const o of [{}, { backwards: true }, { reader: 'function', workers: 30 }]) {
    const ctx = await contextOf(laterDrawing(o))
    const rows = ctx.costs.find((c) => c.endpoint === POST_KEY).rows.filter((r) => ['w', 'db'].includes(r.part) && !r.volume)
    assert.deepStrictEqual(rows.map((r) => [r.part, r.op, r.count, r.later]), [['w', 'process', 1, true], ['db', 'write', 1, true]], JSON.stringify(o))
    assert.strictEqual(byId(judgeDesign(await prep({ mutate: laterProblem() }), laterDrawing(o)), 'H-G03').status, 'pass')
  }
})

// Intent: a write the worker cannot make is said in the reader's words. A row without `later` is in the request: when the server
// can only reach the store through a queue, it waits, and the call is counted in the request; a topic that can lose the message
// gives nothing to wait for
test('later rows: a worker that reaches no database fails H-G03, and an ordinary row behind a reader is waited for', async () => {
  const r = judgeDesign(await prep({ mutate: laterProblem() }), laterDrawing({ noDb: true }))
  assert.match(byId(r, 'H-G03').details.text, /the work left for later \(done by w\) cannot keep or look up the data/)
  const behind = laterDrawing()
  behind.arrows = behind.arrows.filter((a) => !(a.to === 'db' && a.from !== 'w'))
  const ctx = await contextOf(behind)
  assert.deepStrictEqual(ctx.costs.find((c) => c.endpoint === 'GET /items/{id}').rows.filter((x) => x.part === 'db').map((x) => [x.op, x.later ?? false]), [['read', false]])
  assert.strictEqual(byId(judgeDesign(await prep({ mutate: laterProblem() }), behind), 'H-G03').status, 'pass')
  const forgets = { ...behind, parts: behind.parts.map((x) => (x.id === 'q' ? part('q', 'pubsub') : x)) }
  assert.match(byId(judgeDesign(await prep({ mutate: laterProblem() }), forgets), 'H-G03').details.text, /GET \/items\/\{id\}: s1, s2 cannot keep or look up the data/)
})

// Intent: at a steady load the workers must keep up (under_busy), but their time and their losses are not the request's
test('later rows in the steady engine: they load the worker, and add no time and no errors to the endpoint', async () => {
  const enough = (await contextOf(laterDrawing({ workers: 8 }))).steady({ multiplier: 2 })
  const few = (await contextOf(laterDrawing({ workers: 1 }))).steady({ multiplier: 2 })
  assert.strictEqual(series(few, 'w').busy, 2)
  assert.deepStrictEqual([posts(few).errorRate, posts(few).p99Ms], [0, posts(enough).p99Ms])
  const r = judgeDesign(await prep({ mutate: laterProblem() }), laterDrawing({ workers: 1 }))
  assert.strictEqual(byId(r, 'H-G06').status, 'pass')
  assert.strictEqual(byId(r, 'H-G08').status, 'fail')
})

// Intent: a spike waits in the queue and is worked off; the database gets what the workers do, not what arrives
test('later rows in the timeline: a spike is absorbed with no errors, and the store sees the workers rate', async () => {
  const report = (await contextOf(laterDrawing())).timeline(burst(3))
  assert.strictEqual(sumOf(posts(report).dropped), 0)
  assert.ok(Math.max(...series(report, 'w').queue) > 900)
  assert.strictEqual(lastOf(series(report, 'w').queue), 0)
  // 300 creates a second arrive, two workers do 200
  assert.strictEqual(Math.max(...series(report, 'db').groups.find((g) => g.limit === 'writes_per_second').demand), 200)
})

// Intent: too few workers never catch up; no worker alive loses nothing; a slow store holds the workers back. The workers' side
// is never an error. The slow store is one the servers also read in the request, so there its waits fill the servers
test('later rows in the timeline: too few workers, dead workers and a slow store leave a backlog and no errors', async () => {
  const cases = [
    (await contextOf(laterDrawing({ workers: 1 }))).timeline({ multiplier: 1.5 }),
    (await contextOf(laterDrawing())).timeline({ faults: [{ fault: 'kill', at: 10, params: { part: 'w', units: 'all' } }] }),
    (await contextOf(laterDrawing())).timeline({ faults: [{ fault: 'slow', at: 10, params: { part: 'db', factor: 50 } }] }),
  ]
  for (const report of cases) assert.ok(lastOf(series(report, 'w').queue) > 100)
  for (const report of cases.slice(0, 2)) assert.strictEqual(sumOf(posts(report).dropped), 0)
  // the creates never read the database, and fail because the reads waiting for it hold every place
  assert.ok(sumOf(posts(cases[2]).dropped) > 0)
  assert.deepStrictEqual([series(cases[2], 's1').held.full, series(cases[2], 's1').held.waitingFor], [true, 'db'])
})

// Intent: a message the queue itself cannot take was never accepted, so that one is an error
test('later rows in the timeline: a queue over its own limit still fails the request', async () => {
  const report = (await contextOf(laterDrawing({ workers: 8 }))).timeline(burst(5))
  assert.ok(sumOf(posts(report).dropped) > 0)
})

// Intent: "10 s at 3 x, empty again N s later" is a row a problem can write, and the run is long enough to measure it
test('burst with later work: passes when the backlog drains in time, fails when the limit is shorter', async () => {
  const row = (s) => ({ id: 'H-S-t-08', title: 'Spike', why: 'w', kind: 'burst', load: { endpoint: POST_KEY, multiplier: 3, duration_s: 60 }, expect: { queue_drain_within_s: s }, catches: ['wrong/a'] })
  const judge = async (s) => byId(judgeDesign(await prep({ mutate: laterProblem(), visible: [row(s)] }), laterDrawing()), 'H-S-t-08')
  // 60 s of 100 too many a second is 6,000 messages; 100 a second spare drains them in 60 s
  assert.strictEqual((await judge(120)).status, 'pass')
  assert.strictEqual((await judge(30)).status, 'fail')
})

// Intent: a dead worker is no error, so the chaos test must ask for the drain or it would pass a design that never catches up
test('chaos with later work: losing a worker passes with spare capacity and fails when the backlog cannot drain', async () => {
  const row = { id: 'H-S-t-09', title: 'Lose a worker', why: 'w', kind: 'chaos', fault: { type: 'kill', target: 'w', at_s: 10 }, catches: ['wrong/a'] }
  const judge = async (workers) => byId(judgeDesign(await prep({ mutate: laterProblem(), visible: [row] }), laterDrawing({ workers })), 'H-S-t-09')
  assert.strictEqual((await judge(3)).status, 'pass')
  const stuck = await judge(1)
  assert.strictEqual(stuck.status, 'fail')
  assert.match(stuck.summary, /Backlog: w did not drain in time/)
})

// Intent: a misspelt or impossible `later` row is refused when the problem loads
test('later rows: not for a server, and not without a worker or function row', async () => {
  const bad = (rows) => prep({ mutate: (p, h) => { h.costs['POST /items'] = rows } })
  await assert.rejects(bad([{ role: 'server', op: 'handle', count: 1, later: true }]), /always part of the request/)
  await assert.rejects(bad([{ role: 'db', op: 'write', count: 1, later: true }]), /none for a worker or function/)
})

// ---------- cache memory (hidden number cache_hot_set_gb) ----------

// Why 9 GB: two nodes (4.5 GB each usable) hold it exactly and one node holds half
const hotSet = (p, h) => { h.hidden.cache_hot_set_gb = { value: 9, why: 'a test number' } }
// reads that reach the database, per read request (hit ratio 0.8)
const missShare = async (drawing, mutate) => (await contextOf(drawing, mutate)).costs[0].rows.find((r) => r.part === 'db').count

// Intent: the hit ratio shrinks with the share of the hot set the cache holds, and only when the problem names the set
test('cache memory: fits, half fits, no cache, and a problem that names no hot set', async () => {
  assert.strictEqual(await missShare(roomy({ cacheNodes: 2 }), hotSet), 0.2)
  assert.strictEqual(await missShare(roomy({ cacheNodes: 1 }), hotSet), 0.6)
  assert.strictEqual(await missShare(roomy({ noCache: true }), hotSet), 1)
  assert.strictEqual(await missShare(roomy({ cacheNodes: 1 }), () => {}), 0.2)
})

// Intent: the timeline asks the store the same as the steady engine (the lost share is not counted twice), and a store that is
// over because the cache is small says so: with numbers for a visible test, without for a hidden one
test('cache memory: the timeline agrees with the steady engine, and a busy store says the cache is too small', async () => {
  const ctx = await contextOf(roomy({ cacheNodes: 1 }), hotSet)
  const reads = (g) => g.limit === 'reads_per_second'
  assert.strictEqual(ctx.timeline({}).parts.find((p) => p.id === 'db').groups.find(reads).demand[0], ctx.steady({ multiplier: 1 }).parts.find((p) => p.id === 'db').groups.find(reads).demand)
  const small = ctx.steady({ multiplier: 40 })
  const r = require('../judge2/hld/checks').CHECKS.under_busy.check(small)
  assert.match(r.reason, /The cache holds 4\.5 of the 9 GB/)
  assert.match(r.safe, /the cache is too small/)
  assert.doesNotMatch(r.safe, /4\.5|9 GB/)
})

// ---------- the busiest-store fault without a database ----------

// Intent: with only an object store, the slow-down applies to it and the kill is skipped (one managed service, nothing to lose)
test('chaos: busiest_db falls back to the object store for a slow-down, and skips the kill of a managed one', async () => {
  const d = roomy({ store: part('files', 'object-storage', {}) })
  const r = judgeDesign(await prep({ mutate: (p, h) => { for (const rows of Object.values(h.costs)) for (const row of rows) if (row.role === 'db') row.or = ['object_store'] } }), d)
  assert.notStrictEqual(byId(r, 'H-G15').status, 'skip')
  assert.strictEqual(byId(r, 'H-G14').status, 'skip')
  assert.match(byId(r, 'H-G14').summary, /one managed service/)
  const db = judgeDesign(await prep(), roomy())
  assert.deepStrictEqual(['H-G14', 'H-G15'].map((id) => byId(db, id).status === 'skip'), [false, false])
})

// Intent: the screen lists the weak parts one per line, so each has a sentence of its own in the details
test('unit_down: every weak part has its own line', async () => {
  const r = judgeDesign(await prep(), roomy({ store: part('db', 'sql-database', {}) }))
  const t = byId(r, 'H-G12')
  assert.deepStrictEqual(t.details.data.weak.map((w) => w.line.split(':')[0]), ['Losing all of db'])
  assert.strictEqual(t.details.text, t.details.data.weak.map((w) => w.line).join(' '))
  assert.match(t.details.data.weak[0].line, /Nothing is left to do the work of db/)
  assert.doesNotMatch(t.details.text, /100000 %/)
})

// Intent: a message names a part by what the reader called it, never by the drawing's id beside it
test('shape messages name a part by its label alone', async () => {
  const d = roomy()
  d.parts.push({ id: 'n9', kind: 'cache', name: 'Spare cache', sizes: { nodes: 99 } })
  const r = judgeDesign(await prep(), d)
  const said = [...r.designErrors, ...r.warnings].map((e) => e.message)
  assert.ok(said.some((m) => m.startsWith('Spare cache has 99 nodes')), said.join('\n'))
  assert.ok(said.includes('Spare cache is not used by any request.'), said.join('\n'))
})

// Why (first-user test): app servers already over their limit were repeated under "Losing one unit of" the balancer, the cache and the database,
// which blamed the wrong parts. An overload that is there with nothing lost is said once, as that
test('unit_down: an overload that is there without any loss is named once, not under every other part', () => {
  const unitDown = require('../judge2/hld/tests/kinds/unitDown')
  const end = { key: 'GET /a', served: true, errorRate: 0, p99Ms: 5, targetMs: 100, withinTarget: true }
  const at = (busy) => ({ parts: Object.entries(busy).map(([id, b]) => ({ id, busy: b, limit: 'requests_per_second', role: id })), endpoints: [end] })
  // the app servers are over with everything in place; losing the database also overloads it
  const loaded = { lb: 0.2, app: 1.2, db: 0.6 }
  const ctx = {
    loadedParts: () => Object.keys(loaded).map((id) => ({ id, units: 2 })),
    isManagedOne: () => false,
    steady: ({ removed = {} }) => at({ ...loaded, ...(removed.db && { db: 1.4 }), ...(removed.app && { app: 2.4 }) }),
  }
  const out = unitDown.run(ctx, { checks: ['under_busy', 'within_target'], max_busy: 1, p99_within_target: true, max_error_rate: 0 })
  assert.strictEqual(out.status, 'fail')
  // losing 1 of the 2 app servers doubles the load on the other, which is that loss's own doing
  assert.deepStrictEqual(out.data.weak.map((w) => w.line.split(':')[0]), ['Already without any loss', 'Losing one unit of app', 'Losing one unit of db'])
  assert.match(out.data.weak[0].line, /app is 120 % busy/)
  assert.doesNotMatch(out.data.weak[2].line, /app/)
  assert.match(out.safe, /^Already without any loss: .*app.*\. Weak parts: app, db$/)
  // the hidden-safe sentence keeps the measured figure out
  assert.doesNotMatch(out.safe, /120|240/)
  // a loss that makes the old overload much worse still says so, under the part lost
  const worse = unitDown.run({ ...ctx, steady: ({ removed = {} }) => at({ ...loaded, app: removed.lb ? 2.4 : 1.2 }) }, { checks: ['under_busy'], max_busy: 1, max_error_rate: 0 })
  assert.match(worse.data.weak[1].line, /^Losing one unit of lb: app is 240 % busy/)
})
