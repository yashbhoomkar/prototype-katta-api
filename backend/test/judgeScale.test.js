// Tests of the judge's step 3 (JUDGE.md 5.4 to 5.6, 7.1, 7.2): trace, profiles, the scale model and the load, stress and failure verdicts, end to end
// Why they run real Python through judgeDesign: the profiles come from what reader code really did (the harness trace), so a test of a verdict
// has to produce its load the way a reader would, with code; each test changes one thing in the reference design and checks the one verdict it should give
const test = require('node:test')
const assert = require('node:assert/strict')
const { getHost } = require('./judgeKit')
const { judgeDesign } = require('../judge/core/judge')
const { publicJudge } = require('../models/Judge')
const d = require('./fixtures/ordersDesign')

const S = d.SOURCES['order_service.py']
const N = d.SOURCES['notifier.py']

// Runs the reference design with one change, scale tests on: `files` replaces or (null) removes files, `canvas` edits the canvas, `judge` the judge file
const run = async ({ files, canvas, judge, mode = 'submit' } = {}) => {
  const host = await getHost()
  const c = d.canvas()
  if (canvas) canvas(c)
  const j = d.judge()
  if (judge) judge(j)
  return judgeDesign(host, { judge: j, canvas: c, files: d.files(files), mode, lookup: d.lookup })
}
const node = (c, id) => c.nodes.find((n) => n.id === id)
const scaleTest = (r, id) => r.scale.tests.find((t) => t.id === id)
// the reference judge file without the scale tests a test does not want
const only = (...ids) => (j) => { j.scale = j.scale.filter((t) => ids.includes(t.id)) }

// ---- Accepted, and what Run and Submit show of it ----

// Intent: the reference design is the calibration anchor (JUDGE.md 8.4): Accepted, no hint, the stress score at least minHeadroom
test('the reference design is Accepted on Run and on Submit, with no hint and a stress score of at least its headroom', async () => {
  for (const mode of ['run', 'submit']) {
    const r = await run({ mode })
    assert.equal(r.verdict, 'Accepted', `${mode}: ${r.message}`)
    assert.deepEqual(r.hints, [], mode)
    assert.ok(r.scale.score.headroom >= 2, `${mode}: ${JSON.stringify(r.scale.score)}`)
    assert.ok(r.scale.tests.filter((t) => !t.hidden || mode === 'submit').every((t) => t.status === 'passed'), mode)
  }
})

// Intent: JUDGE.md 5.5 "What Submit shows": Run shows the exact numbers and labels them an estimate, Submit shows fixed bands only (the profiles hold hidden inputs)
test('Run shows exact numbers labelled an estimate; Submit shows only the bands', async () => {
  const run1 = await run({ mode: 'run' })
  assert.equal(run1.scale.estimate, true)
  const peak = scaleTest(run1, 'peak')
  assert.ok(peak.parts.every((p) => typeof p.busy === 'number'), 'exact busy figures')
  assert.ok(peak.functions.every((f) => typeof f.latencyMs === 'number'), 'exact latencies')
  assert.ok(Math.abs(scaleTest(run1, 'headroom').headroom - 5) < 0.05, `the reference holds about 5 x: ${scaleTest(run1, 'headroom').headroom}`)

  const sub = await run({ mode: 'submit' })
  assert.equal(sub.scale.estimate, false)
  assert.equal(sub.scale.bands, true)
  const sp = scaleTest(sub, 'peak')
  assert.ok(sp.parts.every((p) => !('busy' in p) && ['under 70 %', '70-100 %', 'over 100 %'].includes(p.band)), 'bands only')
  assert.ok(sp.functions.every((f) => !('latencyMs' in f) && f.within === true), 'within or over only')
  assert.equal(scaleTest(sub, 'headroom').headroom, 5, 'the score is the largest band the design holds')
  assert.equal(scaleTest(sub, 'headroom').maxRps, 2000)
  // the score is the first stress test's, in Run as in Submit
  assert.equal(sub.scale.score.headroom, 5)
  assert.equal(sub.scale.score.firstToBreak.part.startsWith('api'), true, 'the servers of the order service break first')
})

// Intent: Submit shows a hidden scale test's title and status, and not its details (JUDGE.md 7.2); Run never runs it
test('a hidden scale test shows its title and status only, and Run does not run it', async () => {
  const sub = await run()
  const hidden = sub.scale.tests.filter((t) => t.hidden)
  assert.deepEqual(hidden.map((t) => t.id).sort(), ['lunch-rush', 'zone-down'])
  for (const t of hidden) assert.deepEqual(Object.keys(t).sort(), ['group', 'hidden', 'id', 'kind', 'status', 'title'], t.id)
  assert.equal(scaleTest(sub, 'lunch-rush').title, 'A lunch rush is handled')
  const rn = await run({ mode: 'run' })
  assert.ok(rn.scale.tests.every((t) => !t.hidden))
})

// Intent: Run works from the public judge file, which holds the visible scale tests among tests.visible and only the titles of the hidden ones
test('Run works from the public judge: its scale tests are the visible ones without steps', async () => {
  const host = await getHost()
  const r = await judgeDesign(host, { judge: publicJudge(d.judge()), canvas: d.canvas(), files: d.files(), mode: 'run', lookup: d.lookup })
  assert.equal(r.verdict, 'Accepted')
  assert.deepEqual(r.scale.tests.map((t) => t.id), ['peak', 'headroom', 'one-down'])
})

// Intent: JUDGE.md 8.4, "the same submission twice gives the same result"; the scale stage adds no randomness and no order that depends on the machine
test('the same design gives the same scale result twice', async () => {
  const a = await run()
  const b = await run()
  assert.deepEqual(a, b)
})

// ---- Doesn't Scale ----

// Intent: the verdict names the function, the part and the number (JUDGE.md 5.5); Run gives the figure, Submit the band
test("a design that cannot take the peak is Doesn't Scale, naming the function and the part, with a band on Submit and the figure on Run", async () => {
  const heavy = { judge: (j) => { j.traffic.peakRps = 4000 } }
  const sub = await run(heavy)
  assert.equal(sub.verdict, "Doesn't Scale")
  assert.equal(sub.stage, 'scale')
  assert.match(sub.message, /^get_menu: api[12] is over 100 % busy at the peak$/)
  assert.deepEqual(sub.failed, { id: 'peak', title: 'peak', hidden: false, group: 'problem' })
  assert.equal(sub.passed, 5, 'the correctness tests still count as passed')
  assert.equal(sub.hiddenPassed, true)
  assert.deepEqual(sub.scale.tests.map((t) => t.status), ['failed', 'skipped', 'skipped', 'skipped', 'skipped'], 'the tests after the first failure are skipped')
  const rn = await run({ ...heavy, mode: 'run' })
  assert.match(rn.message, /^get_menu: api[12] is \d+ % busy at the peak$/)
  assert.ok(Number(/is (\d+) %/.exec(rn.message)[1]) > 100)
})

// Intent: a hidden load test is judged on the hidden profile too, and what it shows is its title and the message only (JUDGE.md 7.2)
test("a hidden load test the design fails is Doesn't Scale with its title; Run, which does not run it, is Accepted", async () => {
  const edit = { judge: (j) => { j.traffic.peakRps = 700 } }
  const sub = await run(edit)
  assert.equal(sub.verdict, "Doesn't Scale")
  assert.deepEqual(sub.failed, { id: 'lunch-rush', title: 'A lunch rush is handled', hidden: true, group: 'problem' })
  assert.match(sub.message, /at 3 x the peak$/)
  assert.equal(scaleTest(sub, 'peak').status, 'passed')
  assert.deepEqual(Object.keys(scaleTest(sub, 'lunch-rush')).sort(), ['group', 'hidden', 'id', 'kind', 'message', 'status', 'title'])
  const rn = await run({ ...edit, mode: 'run' })
  assert.equal(rn.verdict, 'Accepted')
})

// Intent: the stress test is the second way to be Doesn't Scale: the design takes the peak, but not the headroom the problem asks for
test("a design that takes the peak but not its headroom is Doesn't Scale from the stress test, with what it holds and the first part to break", async () => {
  const edit = { judge: (j) => { j.traffic.peakRps = 800; only('peak', 'headroom', 'one-down')(j); j.scale.find((t) => t.id === 'headroom').minHeadroom = 4 } }
  const sub = await run(edit)
  assert.equal(sub.verdict, "Doesn't Scale")
  assert.deepEqual(sub.failed, { id: 'headroom', title: 'headroom', hidden: false, group: 'problem' })
  assert.match(sub.message, /^the design holds 2 x the peak \(1,600 requests a second\), the test needs 4 x; first to break: api[12], for get_menu$/)
  assert.deepEqual(scaleTest(sub, 'one-down'), { id: 'one-down', title: 'one-down', kind: 'failure', hidden: false, group: 'problem', status: 'skipped' })
  const rn = await run({ ...edit, mode: 'run' })
  assert.match(rn.message, /^the design holds 2\.4\d x the peak \(\d,\d{3} requests a second\), the test needs 4 x; first to break: api[12]/)
})

// Intent: "a design that holds 100 x is reported as holds at least 100 x the peak" (JUDGE.md 5.5)
test('a design that holds 100 x the peak is reported as holding at least that, with the search capped at 24 passes', async () => {
  const r = await run({ judge: (j) => { j.traffic.peakRps = 1; only('headroom')(j) } })
  assert.equal(r.verdict, 'Accepted')
  assert.equal(r.scale.score.headroom, 100)
  assert.equal(r.scale.score.atLeastMax, true)
  assert.equal(r.scale.score.maxRps, 100)
})

// Intent: the load on a part is the sum over all functions, and a function's profile is what the code did on the inputs the tests showed:
// a find on a field with no index is a full scan (100 reads), and it makes the database the first part to break
test('a find with no index costs a scan: the database is the part that breaks, and the review points at the line', async () => {
  const code = S.replace('    row = db("orders_db").Orders.get(order_id)', '    db("orders_db").Orders.find(restaurant_id=order_id)\n    row = db("orders_db").Orders.get(order_id)')
  assert.notEqual(code, S)
  const r = await run({ files: { 'order_service.py': code }, judge: (j) => { j.traffic.peakRps = 250; only('peak', 'headroom')(j) } })
  assert.equal(r.verdict, "Doesn't Scale")
  // 100 reads a scan at 5 ms each is far over get_order's 200 ms target, which is the first thing that is wrong at this traffic
  assert.equal(r.message, 'get_order is over its latency target of 200 ms at the peak')
  const hint = r.hints.find((h) => h.code === 'full_scan')
  assert.ok(hint, JSON.stringify(r.hints))
  assert.equal(hint.file, 'order_service.py')
  assert.equal(typeof hint.line, 'number')
  assert.match(hint.message, /find on Orders by restaurant_id reads the whole table/)
})

// Intent: JUDGE.md 5.4, the reason Submit keeps the more expensive of the visible and hidden profile: code that is cheap only for the published inputs
test('code that is cheap only for the visible inputs is caught by the hidden profile on Submit; Run, which cannot see it, only estimates', async () => {
  // c1 is the customer of every visible get_order; the hidden tests use c7 and c9, which take the slow path
  const code = S.replace('    if row is None:\n        raise UserError("not_found")\n    return row', '    if row is None:\n        raise UserError("not_found")\n    if row["customer_id"] != "c1":\n        db("orders_db").Orders.find(restaurant_id=row["restaurant_id"])\n    return row')
  assert.notEqual(code, S)
  const edit = { files: { 'order_service.py': code }, judge: (j) => { j.traffic.peakRps = 250; only('peak', 'headroom')(j) } }
  const rn = await run({ ...edit, mode: 'run' })
  assert.equal(rn.verdict, 'Accepted', rn.message)
  assert.equal(rn.scale.estimate, true)
  assert.equal(rn.hints.some((h) => h.code === 'full_scan'), false, 'the review never shows what only a hidden input does')
  const sub = await run(edit)
  assert.equal(sub.verdict, "Doesn't Scale")
  assert.equal(sub.message, 'get_order is over its latency target of 200 ms at the peak')
  assert.equal(sub.hints.some((h) => h.code === 'full_scan'), false)
})

// ---- Not Fault Tolerant ----

// Intent: a database with no replica is a single point of failure (JUDGE.md 5.5): it is removed entirely, and the functions that need it have no path
test('one database without a replica is Not Fault Tolerant, naming the function and the part', async () => {
  const r = await run({ canvas: (c) => { node(c, 'db').props = { replicas: 0 } } })
  assert.equal(r.verdict, 'Not Fault Tolerant')
  assert.equal(r.stage, 'scale')
  assert.deepEqual(r.failed, { id: 'one-down', title: 'one-down', hidden: false, group: 'problem' })
  assert.match(r.message, /^place_order has no path from api[12] to orders_db when db is removed \(it has no second unit\)$/)
  assert.ok(r.parts.includes('db'))
  assert.ok(r.hints.some((h) => h.code === 'SINGLE_POINT_OF_FAILURE' && h.part === 'db'), 'the simulator warns about it as well')
})

// Intent: pain point 4 of the first-user test: a failure test names every part whose loss breaks the design in one result, so one Run shows all the weak parts
// (the loop over the parts is done anyway). Here the database has no replica and the notifier has one instance: both are single points of failure.
test('a failure test with two weak parts names both, keeps the first sentence, and highlights both', async () => {
  const single = (c) => {
    node(c, 'notif2').parent = undefined
    c.nodes = c.nodes.filter((n) => n.id !== 'notif2')
    c.edges = c.edges.filter((e) => e.from !== 'notif2' && e.to !== 'notif2')
    node(c, 'notif').props = { instances: 1 }
    node(c, 'db').props = { replicas: 0 }
  }
  const r = await run({ canvas: single })
  assert.equal(r.verdict, 'Not Fault Tolerant')
  assert.equal(r.failed.id, 'one-down')
  assert.match(r.message, /^place_order has no path from api[12] to orders_db when db is removed \(it has no second unit\)\. Every part whose loss breaks the design: .*, .* \(each one alone stops .*\)$/, r.message)
  assert.ok(r.parts.includes('db') && r.parts.includes('notif'), JSON.stringify(r.parts))
})

// Intent: with one weak part the message is exactly what it was before (nothing appended)
test('a failure test with one weak part gives the same text as before', async () => {
  const r = await run({ canvas: (c) => { node(c, 'db').props = { replicas: 0 } } })
  assert.match(r.message, /^place_order has no path from api[12] to orders_db when db is removed \(it has no second unit\)$/)
})

// Intent: a lost instance of a server that has two must not break the design, but one that is the only server of a service must (each part loses one unit)
test('a service on one single-instance server is Not Fault Tolerant; with two instances the same design passes', async () => {
  const single = (c) => {
    node(c, 'notif2').parent = undefined
    c.nodes = c.nodes.filter((n) => n.id !== 'notif2')
    c.edges = c.edges.filter((e) => e.from !== 'notif2' && e.to !== 'notif2')
    node(c, 'notif').props = { instances: 1 }
  }
  const r = await run({ canvas: single })
  assert.equal(r.verdict, 'Not Fault Tolerant')
  assert.match(r.message, /notif/)
  assert.match(r.message, /when notif is removed/)
  const two = await run({ canvas: (c) => { single(c); node(c, 'notif').props = { instances: 2 }; node(c, 'notif').parent = undefined; node(c, 'api1').parent = undefined; node(c, 'api2').parent = undefined } })
  // Why the design now fails the zone test and not one-down: with two instances the one-down test passes, but every part is outside both zones, so no zone holds a
  // copy of anything (JUDGE.md 5.5); before that rule empty zones let this design pass the zone test too
  assert.equal(two.verdict, 'Not Fault Tolerant')
  assert.equal(two.failed.id, 'zone-down')
  assert.match(two.message, /^no zone holds a copy of .+: draw two zones and put a copy of each part in each$/)
})

// Intent: JUDGE.md 5.5 each_zone: with both servers in one zone, losing that zone loses the whole service; Run, which does not run a hidden test, is Accepted
test('a hidden zone test fails a design whose servers share one zone, and shows only its title', async () => {
  const edit = { canvas: (c) => { node(c, 'api2').parent = 'za'; node(c, 'notif2').parent = 'za' } }
  const sub = await run(edit)
  assert.equal(sub.verdict, 'Not Fault Tolerant')
  assert.deepEqual(sub.failed, { id: 'zone-down', title: 'zone-down', hidden: true, group: 'problem' })
  assert.match(sub.message, /zone "Zone A" is down$/)
  const rn = await run({ ...edit, mode: 'run' })
  assert.equal(rn.verdict, 'Accepted')
})

// Intent: with no zone drawn, the whole design is one failure domain, so a design cannot pass a zone test by not drawing zones
test('a canvas with no zone drawn fails the zone test as one big zone', async () => {
  const r = await run({ canvas: (c) => { c.groups = []; for (const n of c.nodes) delete n.parent } })
  assert.equal(r.verdict, 'Not Fault Tolerant')
  assert.deepEqual(r.failed, { id: 'zone-down', title: 'zone-down', hidden: true, group: 'problem' })
  assert.match(r.message, /the whole design \(it has no zone drawn\) is down/)
})

// Intent: JUDGE.md 7.1 puts Doesn't Scale before Not Fault Tolerant, so a design that fails both is told the first
test("Doesn't Scale outranks Not Fault Tolerant, and Not Fault Tolerant outranks Accepted", async () => {
  const both = await run({ canvas: (c) => { node(c, 'db').props = { replicas: 0 } }, judge: (j) => { j.traffic.peakRps = 4000 } })
  assert.equal(both.verdict, "Doesn't Scale")
  assert.equal(both.failed.id, 'peak')
})

// ---- the caps, the hints, the stages before ----

// Intent: JUDGE.md 8.3.1, a reader cannot pass by setting a thousand instances: the setting is clamped and a hint names every clamp
test('settings above the problem\'s caps are clamped and every clamp is a hint', async () => {
  const r = await run({ canvas: (c) => { node(c, 'api1').props = { instances: 1000 } }, judge: (j) => { j.caps.instances = 4; j.caps.maxInstances = 4 } })
  const clamp = r.hints.filter((h) => h.code === 'clamped')
  assert.deepEqual(clamp.map((h) => [h.part, h.setting, h.from, h.to]), [['api1', 'instances', 1000, 4]])
  assert.match(clamp[0].message, /instances is 1000, but this problem allows at most 4, so it is judged with 4/)
  assert.equal(r.verdict, 'Accepted')
})

// Intent: a clamp is also what makes a wrong design fail "with every setting at its cap" (JUDGE.md 8.4)
test('a design that only passes with settings above the caps fails once they are clamped', async () => {
  const edit = { judge: (j) => { j.traffic.peakRps = 4000; j.caps.instances = 2; j.caps.maxInstances = 2; only('peak')(j) } }
  const big = (c) => { for (const id of ['api1', 'api2']) node(c, id).props = { instances: 1 } }
  const small = await run({ ...edit, canvas: big })
  assert.equal(small.verdict, "Doesn't Scale")
  const clamped = await run({ ...edit, canvas: (c) => { for (const id of ['api1', 'api2']) node(c, id).props = { instances: 100 } } })
  assert.equal(clamped.verdict, "Doesn't Scale", 'a thousand instances are judged as the cap')
  assert.ok(clamped.hints.some((h) => h.code === 'clamped'))
})

// Intent: a handler or schedule no scenario triggered has no profile, and the review says its load is not counted (JUDGE.md 5.4)
test('a schedule no test made fire is a hint on Run and on Submit, worded for what each knows', async () => {
  const noAdvance = (j) => { const t = j.correctness.find((x) => x.id === 'push-after-order'); t.steps = t.steps.filter((s) => !('advance' in s)) }
  const rn = await run({ judge: noAdvance, mode: 'run' })
  assert.deepEqual(rn.hints.filter((h) => h.code === 'schedule_never_ran').map((h) => h.message), ['expire_unpaid_orders never ran in the tests, so its load is not counted'])
  const sub = await run({ judge: noAdvance })
  assert.match(sub.hints.find((h) => h.code === 'schedule_never_ran').message, /^expire_unpaid_orders never ran in the visible tests/)
  assert.equal(sub.verdict, 'Accepted')
})

// Intent: a handler that nothing published to in any test is the same hint
test('a handler no test reached is a hint', async () => {
  const r = await run({ judge: (j) => { const t = j.correctness.find((x) => x.id === 'push-after-order'); t.steps = t.steps.filter((s) => !('deliver' in s) && !('expect_external' in s)) } , mode: 'run' })
  assert.ok(r.hints.some((h) => h.code === 'handler_never_ran' && /^on_order_event never ran in the tests/.test(h.message)), JSON.stringify(r.hints))
})

// Intent: JUDGE.md 5.6, a live call whose result nothing used could be a publish
test('a live call that returns nothing in every test is a hint to publish instead', async () => {
  const service = S.replace('    return order\n\n\ndef get_order', '    call("notifier", "audit", order["id"])\n    return order\n\n\ndef get_order').replace('from katta import db,', 'from katta import call, db,')
  const notifier = `${N}\n\ndef audit(order_id):\n    return None\n`
  const r = await run({ files: { 'order_service.py': service, 'notifier.py': notifier }, canvas: (c) => c.edges.push({ from: 'api1', to: 'notif' }, { from: 'api2', to: 'notif2' }) })
  assert.equal(r.verdict, 'Accepted', r.message)
  const hint = r.hints.find((h) => h.code === 'call_could_publish')
  assert.ok(hint, JSON.stringify(r.hints))
  assert.match(hint.message, /order_service\.py calls notifier\.audit and, in every test, nothing came back/)
})

// Intent: JUDGE.md 5.6, a cache written but never read, or read but never written, earns nothing
test('a cache that is only read, or only written, is a hint', async () => {
  const noSet = S.replace('    menus.set(restaurant_id, menu)\n', '')
  const read = await run({ files: { 'order_service.py': noSet } })
  assert.deepEqual(read.hints.filter((h) => h.code.startsWith('cache_')).map((h) => [h.code, h.part]), [['cache_never_written', 'menu_cache']])
  const noGet = S.replace('    hit = menus.get(restaurant_id)\n    if hit is not None:\n        return hit\n', '')
  const written = await run({ files: { 'order_service.py': noGet } })
  assert.deepEqual(written.hints.filter((h) => h.code.startsWith('cache_')).map((h) => [h.code, h.part]), [['cache_never_read', 'menu_cache']])
})

// Intent: JUDGE.md 5.6, one service file serving two clients whose traffic is very different is a split candidate
test('a service file serving two clients with very different traffic is a split candidate', async () => {
  const r = await run({
    judge: (j) => {
      j.clients.push({ id: 'staff_app', title: 'Staff app' })
      j.functions.find((f) => f.name === 'get_menu').share = 0.9
      j.functions.find((f) => f.name === 'place_order').share = 0.07
      const o = j.functions.find((f) => f.name === 'get_order')
      o.share = 0.03
      o.client = 'staff_app'
    },
    canvas: (c) => {
      c.nodes.push(d.node('app2', 'client', { app: 'staff_app' }))
      c.edges.push({ from: 'app2', to: 'lb' })
    }
  })
  const hint = r.hints.find((h) => h.code === 'split_candidate')
  assert.ok(hint, `${r.verdict} ${r.message} ${JSON.stringify(r.hints)}`)
  assert.match(hint.message, /^order_service\.py serves get_menu, place_order for the customer_app \(97 % of the traffic\) and get_order for the staff_app \(3 % of the traffic\)/)
})

// Intent: the scale stage runs only when every test before it passed (JUDGE.md 7.1), so an earlier failure has no scale result and no scale hint
test('a design that fails a correctness test has no scale result', async () => {
  const r = await run({ files: { 'order_service.py': S.replace('"total": float(total)', '"total": 0.0') } })
  assert.equal(r.verdict, 'Wrong Answer')
  assert.equal(r.scale, undefined)
})

// Intent: a handler's load lands on its own part (the notifier), so a design with one weak notifier fails on the notifier, not on the order service
test('work behind a queue is charged to the part that handles it', async () => {
  // every order makes the notifier do 500 reads of the database: 40 orders a second is then 20,000 reads a second
  const heavy = N.replace('        external("push").send(msg["order_id"])', '        external("push").send(msg["order_id"])\n        for _ in range(500):\n            db("orders_db").Orders.get(msg["order_id"])')
  const r = await run({ files: { 'notifier.py': heavy }, judge: only('peak') })
  assert.equal(r.verdict, "Doesn't Scale")
  assert.match(r.message, /^place_order: db is over 100 % busy at the peak$/, 'named after the function whose publishes feed the handler')
})

// Intent: with allowBacklog a queue may lag behind, but only when its handlers are what puts the part over
test('a load test that allows a backlog lets the handlers lag, and one that does not does not', async () => {
  const heavy = N.replace('        external("push").send(msg["order_id"])', '        external("push").send(msg["order_id"])\n        for _ in range(500):\n            db("orders_db").Orders.get(msg["order_id"])')
  const lag = await run({ files: { 'notifier.py': heavy }, judge: (j) => { j.scale = [{ id: 'peak', kind: 'load', scale: 1, allowBacklog: true }] } })
  assert.equal(lag.verdict, 'Accepted', lag.message)
  const strict = await run({ files: { 'notifier.py': heavy }, judge: (j) => { j.scale = [{ id: 'peak', kind: 'load', scale: 1 }] } })
  assert.equal(strict.verdict, "Doesn't Scale")
})
