// tests: the generic tests the judge derives from each problem's visible scenarios, and the generic scale defaults (JUDGE.md 8.9)
// Why most of them need no Python: the derivation is a pure function of the judge file, so what it builds is checked as data; only the last
// ones run a whole design, to prove a derived test really fails a design and carries its group to the result.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { genericTests, scaleOf } = require('../judge/core/generic')
const { validateJudge, publicJudge } = require('../models/Judge')
const { judgeDesign } = require('../judge/core/judge')
const { getHost } = require('./judgeKit')
const d = require('./fixtures/ordersDesign')

const FILE = 'order-status-updates.json'
// a small judge file shape: two functions (one idempotent), one at-least-once topic, and the visible scenarios the derivation reads
const call = (fn, args, as) => ({ call: fn, args, ...(as && { as }) })
const judgeOf = (extra = {}) => ({
  functions: [{ name: 'place', idempotent: true }, { name: 'read' }],
  topics: [{ name: 'events', atLeastOnce: true }],
  ...extra
})
const tests = {
  write: { id: 'write', title: 'A write', steps: [call('place', ['k'], 'o'), { expect: { id: '$o.id' } }, call('read', ['$o.id']), { expect: { ok: true } }] },
  one: { id: 'one', title: 'One call only', steps: [call('place', ['k']), { expect: { ok: true } }] },
  mail: { id: 'mail', title: 'Mail', steps: [call('place', ['k']), { deliver: true }, { expect_external: 'push.send', times: 1 }] },
  fails: { id: 'fails', title: 'Refused', steps: [call('place', ['bad']), { expect: { error: 'declined' } }, call('read', ['x']), { expect: { ok: true } }] }
}
const kindsOf = (list) => list.map((t) => t.id)

// Intent: each of the four kinds is built from the visible scenarios in a fixed order (kind after kind, scenario after scenario), as hidden tests of the generic group
test('the four kinds are derived from the visible scenarios, hidden, in a fixed order, with generated ids and titles', () => {
  const list = genericTests(judgeOf(), [tests.write, tests.mail])
  assert.deepEqual(kindsOf(list), [
    'generic-restart-write', 'generic-restart-mail',
    'generic-flush-write', 'generic-flush-mail',
    'generic-retry-write', 'generic-retry-mail',
    'generic-duplicate-mail'
  ])
  assert.ok(list.every((t) => t.hidden === true && t.group === 'generic'))
  assert.equal(list[0].title, 'generic: survives restart (from A write)')
  assert.equal(list[2].title, 'generic: survives cache flush (from A write)')
  assert.equal(list[4].title, 'generic: retry applied once (from A write)')
  assert.equal(list[6].title, 'generic: duplicate delivery handled once (from Mail)')
  assert.deepEqual(genericTests(judgeOf(), [tests.write, tests.mail]), list, 'the same file gives the same list')
})

// Intent: a restart or a flush goes before the last step that reads, so everything the scenario did before it is what must survive; a scenario that is one call has nothing yet to lose
test('a restart or a cache flush goes before the final checks, and a one-call scenario gets none', () => {
  const [restart] = genericTests(judgeOf(), [tests.write])
  assert.deepEqual(restart.steps.map((s) => s.fault || Object.keys(s)[0]), ['call', 'expect', 'restart_services', 'call', 'expect'])
  assert.deepEqual(kindsOf(genericTests(judgeOf({ topics: [], functions: [{ name: 'place' }] }), [tests.one])), [])
  const [mailRestart] = genericTests(judgeOf(), [tests.mail])
  assert.deepEqual(mailRestart.steps.map((s) => s.fault || Object.keys(s)[0]), ['call', 'restart_services', 'deliver', 'expect_external'])
})

// Intent: a retry repeats each call to an idempotent function with the same arguments and expects the same result, leaving the scenario's own checks where they were
test('a retry repeats every idempotent call and expects the same result; later checks are unchanged', () => {
  const retry = genericTests(judgeOf(), [tests.write]).find((t) => t.id === 'generic-retry-write')
  assert.deepEqual(retry.steps, [
    call('place', ['k'], 'o'), { expect: { id: '$o.id' } }, call('place', ['k']), { expect: '$o' },
    call('read', ['$o.id']), { expect: { ok: true } }
  ])
  // a call with no name of its own is given one, so the repeat can be compared with it
  const named = genericTests(judgeOf(), [tests.mail]).find((t) => t.id === 'generic-retry-mail')
  assert.deepEqual(named.steps.slice(0, 2), [call('place', ['k'], '_retry1'), call('place', ['k'])])
  assert.deepEqual(named.steps.slice(2), [{ expect: '$_retry1' }, { deliver: true }, { expect_external: 'push.send', times: 1 }])
  // a call that is expected to fail must fail the same way again
  const refused = genericTests(judgeOf(), [tests.fails]).find((t) => t.id === 'generic-retry-fails')
  assert.deepEqual(refused.steps.slice(0, 4), [call('place', ['bad']), { expect: { error: 'declined' } }, call('place', ['bad']), { expect: { error: 'declined' } }])
})

// Intent: duplicate delivery is switched on before the first step for every at-least-once topic, and only for scenarios that deliver
test('duplicate delivery is derived only for scenarios that deliver, one fault per at-least-once topic', () => {
  const list = genericTests(judgeOf({ topics: [{ name: 'events', atLeastOnce: true }, { name: 'other', atLeastOnce: true }, { name: 'plain' }] }), [tests.write, tests.mail])
  const dup = list.filter((t) => t.id.startsWith('generic-duplicate'))
  assert.deepEqual(kindsOf(dup), ['generic-duplicate-mail'])
  assert.deepEqual(dup[0].steps.slice(0, 2), [{ fault: 'duplicate_delivery', topic: 'events' }, { fault: 'duplicate_delivery', topic: 'other' }])
})

// Intent: the `generic` block switches a kind off, and a file with no markers derives no retry and no duplicate test
test('a switch in the generic block turns a kind off, and no marker means no retry or duplicate test', () => {
  const off = genericTests(judgeOf({ generic: { restart: false, cacheFlush: false, retry: false } }), [tests.write, tests.mail])
  assert.deepEqual(kindsOf(off), ['generic-duplicate-mail'])
  const bare = genericTests({ functions: [{ name: 'place' }] }, [tests.write, tests.mail])
  assert.deepEqual(kindsOf(bare), ['generic-restart-write', 'generic-restart-mail', 'generic-flush-write', 'generic-flush-mail'])
})

// Intent: a file with no `scale` gets the five generic tests, a tuned figure or a false changes one, and a present array (even an empty one) still wins
test('the scale defaults are the generic five, tunable, and a present scale array wins', () => {
  // the two generic chaos tests come after the five (JUDGE.md 8.10) and have their own file, judgeChaos.test.js
  const five = scaleOf({}).filter((t) => t.kind !== 'chaos')
  assert.deepEqual(scaleOf({}).slice(5).map((t) => t.id), ['part-dies', 'slow-store'])
  assert.deepEqual(five.map((t) => [t.id, t.kind, t.scale ?? t.minHeadroom, t.remove, t.hidden === true]), [
    ['peak', 'load', 1, undefined, false], ['rush-hour', 'load', 3, undefined, true], ['headroom', 'stress', 2, undefined, false],
    ['one-down', 'failure', 1, 'each_part', false], ['zone-down', 'failure', 1, 'each_zone', true]
  ])
  assert.ok(five.every((t) => t.group === 'generic'))
  const tuned = scaleOf({ generic: { scale: { rush: 5, headroom: 3, zoneDown: false }, chaos: false } })
  assert.deepEqual(tuned.map((t) => t.id), ['peak', 'rush-hour', 'headroom', 'one-down'])
  assert.equal(tuned[1].scale, 5)
  assert.equal(tuned[2].minHeadroom, 3)
  assert.deepEqual(scaleOf({ generic: { scale: false, chaos: false } }), [])
  assert.deepEqual(scaleOf({ generic: { scale: false } }).map((t) => t.id), ['part-dies', 'slow-store'], 'the chaos defaults have a switch of their own')
  const own = [{ id: 'mine', kind: 'load', scale: 1 }]
  assert.equal(scaleOf({ scale: own }), own)
  assert.deepEqual(scaleOf({ scale: [] }), [])
})

// Intent: the new fields of the file are checked like the others, each failing field named by its path
test('the validator accepts the markers and the generic block, and names what is wrong', () => {
  const ok = d.judge()
  ok.functions[1].idempotent = true
  ok.topics = [{ name: 'order_events', atLeastOnce: true }]
  ok.generic = { restart: false, scale: { rush: 4, headroom: 2, zoneDown: false } }
  delete ok.scale
  assert.deepEqual(validateJudge(ok, FILE), [])
  const bad = (edit, pattern) => {
    const j = d.judge()
    edit(j)
    assert.match(validateJudge(j, FILE).join('\n'), pattern)
  }
  bad((j) => { j.functions[0].idempotent = 'yes' }, /functions\[0\]\.idempotent must be true or false/)
  bad((j) => { j.topics = [{ name: 'a', atLeastOnce: 1 }] }, /topics\[0\]\.atLeastOnce must be true or false/)
  bad((j) => { j.topics = [{ name: 'a' }, { name: 'a' }] }, /topics\[1\]\.name "a" is used twice/)
  bad((j) => { j.generic = { restart: 'no' } }, /generic\.restart must be true or false/)
  bad((j) => { j.generic = { bogus: true } }, /generic\.bogus is not a known field/)
  bad((j) => { j.generic = { scale: { rush: 101 } } }, /generic\.scale\.rush must be false or a number above 0 to 100/)
  bad((j) => { j.generic = { scale: { headroom: 0.5 } } }, /generic\.scale\.headroom must be false or a number from 1 to 100/)
  bad((j) => { j.generic = { scale: { nope: 1 } } }, /generic\.scale\.nope is not a known field/)
  bad((j) => { j.correctness[0].id = 'generic-restart-x' }, /must not start with "generic-"/)
})

// Intent: the page can list the generic tests before any Submit: they are hidden entries of the public file with their group, and the default scale tests carry theirs
test('the public judge lists the generic tests by id, title and group, without their steps', () => {
  const j = d.judge()
  j.functions[1].idempotent = true
  j.topics = [{ name: 'order_events', atLeastOnce: true }]
  delete j.scale
  const pub = publicJudge(j)
  const generic = pub.tests.hidden.filter((t) => t.group === 'generic')
  assert.ok(generic.some((t) => t.id.startsWith('generic-restart-')) && generic.some((t) => t.id.startsWith('generic-duplicate-')))
  assert.ok(generic.some((t) => t.id === 'rush-hour') && generic.some((t) => t.id === 'zone-down'))
  assert.ok(pub.tests.hidden.every((t) => Object.keys(t).sort().join() === 'group,id,title'))
  assert.ok(pub.tests.visible.filter((t) => !t.steps).every((t) => t.group === 'generic'))
  assert.ok(pub.tests.visible.filter((t) => t.steps).every((t) => t.group === 'problem'))
})

// Intent: a derived test really fails a design that breaks its rule, the verdict names it as a hidden test of the generic group (title only), and the group's switch lets the design through
test('a duplicate delivery the design does not survive fails a generic test, and switching the kind off passes it', async () => {
  const host = await getHost()
  const run = (edit) => {
    const j = d.judge()
    j.scale = []
    j.topics = [{ name: 'order_events', atLeastOnce: true }]
    if (edit) edit(j)
    return judgeDesign(host, { judge: j, canvas: d.canvas(), files: d.files(), mode: 'submit', lookup: d.lookup })
  }
  const r = await run()
  assert.equal(r.verdict, 'Wrong Answer')
  assert.deepEqual(r.failed, { id: 'generic-duplicate-push-after-order', title: 'generic: duplicate delivery handled once (from ' + d.judge().correctness.find((t) => t.id === 'push-after-order').title + ')', hidden: true, group: 'generic' })
  assert.equal(r.message, null)
  assert.deepEqual(r.results.filter((x) => x.hidden).map((x) => x.group), ['generic'])
  assert.ok(r.results.filter((x) => !x.hidden).every((x) => x.group === 'problem'))
  const off = await run((j) => { j.generic = { duplicate: false } })
  assert.equal(off.verdict, 'Accepted')
  assert.equal(off.hiddenPassed, true)
})
