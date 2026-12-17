// tests: the small pure pieces of judge step 2 on their own (part kinds, the expect comparison, return-type checks) and what the Python reader of a file reports
const { test } = require('node:test')
const assert = require('node:assert')
const { fileKindOf } = require('../judge/core/parts')
const { compare, isTypeWord } = require('../judge/core/expect')
const { mismatch, parseType } = require('../judge/core/types')
const { lookup } = require('./fixtures/ordersDesign')
const { getHost } = require('./judgeKit')
const { judgeSubmission } = require('../judge/core/submission')

// Intent: the table of which part has which kind of file is the one definition the canvas check and the judge share, so each row is pinned
test('fileKindOf follows the table of parts and files', () => {
  const kind = (id) => fileKindOf(lookup.get(id))
  assert.strictEqual(kind('server'), 'service')
  assert.strictEqual(kind('function'), 'service')
  assert.strictEqual(kind('sql-database'), 'schema')
  assert.strictEqual(kind('cache'), 'cache')
  assert.strictEqual(kind('queue'), 'topic')
  assert.strictEqual(kind('event-stream'), 'topic')
  assert.strictEqual(kind('pubsub'), 'topic')
  assert.strictEqual(kind('scheduler'), 'schedule')
  // parts that run no reader code have no file
  for (const id of ['client', 'load-balancer', 'cdn', 'external-service', 'notification', 'data-pipeline']) assert.strictEqual(kind(id), null, id)
  assert.strictEqual(fileKindOf(undefined), null)
})

// Intent: `expect` is how a test says what it wants, so partial objects, exact lists and the type words are each pinned
test('compare matches partially, exactly for lists, and by type word', () => {
  assert.strictEqual(compare({ a: 1 }, { a: 1, b: 2 }), null)
  assert.strictEqual(compare({ a: 1 }, { a: 2 }).at, 'a')
  assert.match(compare({ a: 1 }, {}).message, /a: missing/)
  assert.strictEqual(compare([1, 2], [1, 2]), null)
  assert.ok(compare([1, 2], [1, 2, 3]))
  assert.ok(compare([1, 2], [2, 1]))
  assert.strictEqual(compare(25, 25.0), null)
  assert.strictEqual(compare({ id: '$str', n: '$int', f: '$number', b: '$bool', l: '$list', d: '$dict', z: '$null', x: '$any' }, { id: 'x', n: 1, f: 1.5, b: false, l: [], d: {}, z: null, x: 5 }), null)
  assert.ok(compare('$int', 1.5))
  assert.ok(compare('$str', 5))
  assert.ok(compare('$null', 0))
  assert.ok(compare({ a: { b: 1 } }, { a: { b: 2 } }).at === 'a.b')
  assert.ok(isTypeWord('$any') && !isTypeWord('$o1') && !isTypeWord(5))
})

// Intent: a return value is checked against the judge's types, so every kind of mismatch has a message that names the place
test('mismatch checks builtin, list and named types and names the path', () => {
  const types = { Item: { id: 'str', qty: 'int' }, Order: { id: 'str', items: 'list[Item]', meta: 'dict', paid: 'bool', total: 'number' } }
  const order = { id: 'o1', items: [{ id: 'a', qty: 2 }], meta: {}, paid: true, total: 2.5 }
  assert.strictEqual(mismatch(order, 'Order', types), null)
  assert.strictEqual(mismatch(order, 'dict', types), null)
  assert.match(mismatch('x', 'int', types), /expected int, got a string/)
  assert.match(mismatch(1.5, 'int', types), /expected int/)
  assert.match(mismatch(null, 'Order', types), /expected Order, got null/)
  assert.match(mismatch({ ...order, id: 5 }, 'Order', types), /^id: expected str, got a number/)
  assert.match(mismatch({ ...order, items: [{ id: 'a', qty: 'two' }] }, 'Order', types), /^items\[0\]\.qty: expected int, got a string/)
  assert.match(mismatch({ ...order, items: [{ id: 'a' }] }, 'Order', types), /Item is missing the field qty/)
  assert.match(mismatch({ id: 'o1' }, 'Order', types), /^Order is missing the field items/)
  assert.match(mismatch({ ...order, items: 'x' }, 'Order', types), /items: expected a list/)
  assert.match(mismatch(1, 'Nope', types), /the judge has no type Nope/)
  assert.match(mismatch(1, 'list[', types), /not valid/)
  // a field called like a prototype member is not found on the type
  assert.match(mismatch({}, 'constructor', types), /no type constructor/)
  assert.deepStrictEqual(parseType('list[list[int]]').type, { kind: 'list', of: { kind: 'list', of: { kind: 'builtin', name: 'int' } } })
})

// the facts the Python reader reports about each file, through the compile of a real job
const factsOf = async (files) => {
  let info
  await judgeSubmission(await getHost(), {
    files, parts: [], scenarios: [],
    afterCompile: (compile) => { info = compile.info; return { stage: 'done' } },
  })
  return info
}

// Intent: the shape checks are only as good as this reading, so aliases and look-alike names must be read as the SDK or not read at all
test('the file reader follows SDK aliases and ignores names the file defines itself', async () => {
  const info = await factsOf({
    'a.py': 'from katta import db as database, Cache as C, Topic\nimport katta as k\ndef f():\n    return database("x").T.get("a")\ndef g():\n    return k.external("p").charge(1)\nc = C("c")\n',
    // `db` is a function of this file, so db("x") is not the SDK and must not be read as a database call
    'b.py': 'from katta import Cache\ndef db(name):\n    return name\ndef f():\n    return db("x")\nCache = lambda *a: 0\nc = Cache("c")\n',
    // a Cache call inside a function is not a declaration of the file
    'c.py': 'from katta import Cache\ndef make():\n    return Cache("late")\n',
  })
  assert.deepStrictEqual(info['a.py'].sdk.map((s) => [s.op, s.name]).sort(), [['db', 'x'], ['external', 'p']])
  assert.strictEqual(info['a.py'].caches.length, 1)
  assert.deepStrictEqual(info['b.py'].sdk, [])
  assert.strictEqual(info['b.py'].caches.length, 0)
  assert.strictEqual(info['c.py'].caches.length, 0)
  assert.deepStrictEqual(info['a.py'].defs.map((d) => d.name), ['f', 'g'])
})

// Intent: the validator and the runner must read one step the same way; an expect_query carries its own `expect`, so it is a query, never a plain expect
test('stepKind picks expect_query whenever it is present, and the validator and the runner agree', async () => {
  const { stepKind, kindKeysOf } = require('../judge/core/steps')
  const { validateJudge } = require('../models/Judge')
  const { judge } = require('./fixtures/ordersDesign')
  assert.deepStrictEqual(stepKind({ expect: {}, expect_query: 'get_menu', args: ['r1'] }), { kind: 'expect_query', kinds: ['expect', 'expect_query'] })
  assert.strictEqual(stepKind({ expect_query: 'get_menu', expect: {} }).kind, 'expect_query')
  assert.strictEqual(stepKind({ call: 'x' }).kind, 'call')
  assert.strictEqual(stepKind({}).kind, undefined)
  assert.strictEqual(kindKeysOf('expect_query'), 2)
  // the order of the keys in the file does not change what runs: the query step must read the stored rows and fail on a wrong expectation
  const j = judge()
  j.correctness[0].steps = [{ expect: { restaurant_id: 'nope' }, expect_query: 'get_menu', args: ['r1'] }]
  assert.deepStrictEqual(validateJudge(j, 'order-status-updates.json').filter((e) => /one step/.test(e)), [])
  const { ScenarioRunner } = require('../judge/core/scenario')
  const runner = new ScenarioRunner({}, {})
  let ran = null
  runner.handlers.expect_query = async () => { ran = 'expect_query'; return { ok: true } }
  runner.handlers.expect = async () => { ran = 'expect'; return { ok: true } }
  const type = stepKind({ expect: {}, expect_query: 'get_menu', args: [] }).kind
  await runner.handlers[type]({}, {})
  assert.strictEqual(ran, 'expect_query')
})

// Intent: a reader's floating-point sum must not be a Wrong Answer for being a few units in the last place off; a real difference still is
test('compare allows a relative 1e-9 (absolute 1e-12 near zero) on numbers, and nothing else', () => {
  assert.strictEqual(compare(0.3, 0.1 + 0.2), null)
  assert.strictEqual(compare({ total: 25 }, { total: 25.000000001 - 1e-9 + 1e-12 }), null)
  assert.strictEqual(compare([0.3, 12.5], [0.1 + 0.2, 12.5]), null)
  assert.strictEqual(compare(1e12, 1e12 + 100), null)
  assert.strictEqual(compare(0, 1e-13), null)
  assert.ok(compare(0.3, 0.3001))
  assert.ok(compare(1e12, 1e12 + 10000))
  assert.ok(compare(0, 1e-9))
  assert.ok(compare(25, 26))
  // a number is still not a string or a boolean, and a NaN or an infinity is never close to anything
  assert.ok(compare(1, true))
  assert.ok(compare(1, '1'))
  assert.ok(compare(Infinity, 1e308))
  assert.strictEqual(compare(Infinity, Infinity), null)
})
