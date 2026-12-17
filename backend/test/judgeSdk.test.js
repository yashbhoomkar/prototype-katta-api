// Tests of the katta SDK and the in-memory parts as reader code uses them (JUDGE.md 3, 4, 5.3), through the real
// harness: Pyodide, the restricted loader and the engine, in one process.
const test = require('node:test')
const assert = require('node:assert/strict')
const { judge, runService, outcome } = require('./judgeKit')

// one SQL store, one cache, one topic and an external payments mock: the parts of the example in JUDGE.md
const ORDERS_DB = `
from katta import Table, key, index, unique
class Orders(Table):
    id: str = key()
    customer_id: str = index()
    idempotency_key: str = unique()
    total: float
    status: str = "new"
`
const CACHE = 'from katta import Cache\ncache = Cache(ttl_seconds=60, eviction="lru", max_items=2)\n'
const TOPIC = 'from katta import Topic\ntopic = Topic(delivery="at_least_once")\n'
const PARTS = [
  { name: 'orders_db', kind: 'store', store: 'sql-database' },
  { name: 'menu_cache', kind: 'cache' },
  { name: 'order_events', kind: 'topic', mode: 'queue' },
  { name: 'payments', kind: 'external', mock: 'payments' },
  { name: 'push', kind: 'external', mock: 'push' }
]
const FILES = { 'orders_db.py': ORDERS_DB, 'menu_cache.py': CACHE, 'order_events.py': TOPIC }

// runs steps against `svc.py` plus the parts above; returns the one scenario
const run = (source, steps, extra = {}) =>
  judge({ files: { 'svc.py': source, ...FILES, ...(extra.files || {}) }, parts: [{ name: 'svc', kind: 'service' }, ...PARTS, ...(extra.parts || [])], scenarios: [{ id: 's', steps }], options: extra.options }).then((r) => {
    assert.equal(r.internalError, null, 'no bug in the harness itself')
    return r.stage === 'compile' ? r : r.scenarios[0]
  })
const values = (sc) => sc.steps.map((s) => (s.ok ? s.value : { error: s.error }))

test('call a contract function: arguments in, JSON-like value out, records allow item.price and item["price"]', async () => {
  const sc = await run('def total(items):\n    return sum(i.price * i["qty"] for i in items)', [{ call: 'total', args: [[{ price: 12.5, qty: 2 }, { price: 1, qty: 3 }]] }])
  assert.deepEqual(values(sc), [28])
})

test('rows come back as records, a float field comes back as a float, and an insert checks the declared fields', async () => {
  const sc = await run(
    `
from katta import db
def make():
    o = db("orders_db").Orders.insert({"id": "o1", "customer_id": "c1", "idempotency_key": "k1", "total": 25.0})
    return [o.total, type(o.total).__name__, o.status, o["id"]]
def bad():
    db("orders_db").Orders.insert({"id": "o2"})
`,
    [{ call: 'make' }, { call: 'bad' }]
  )
  assert.deepEqual(sc.steps[0].value, [25, 'float', 'new', 'o1'])
  assert.equal(sc.steps[1].error.type, 'SchemaError')
  assert.match(sc.steps[1].error.message, /missing fields customer_id, idempotency_key, total/)
  assert.equal(sc.steps[1].error.traceback[0].file, 'svc.py', 'the traceback names the reader file and line')
  assert.equal(sc.steps[1].error.traceback[0].line, 7)
  assert.equal(sc.status, 'runtime_error')
})

test('unique and key violations are DuplicateKeyError the reader can catch', async () => {
  const sc = await run(
    `
from katta import db, DuplicateKeyError
def twice():
    t = db("orders_db").Orders
    t.insert({"id": "o1", "customer_id": "c1", "idempotency_key": "k1", "total": 1})
    try:
        t.insert({"id": "o2", "customer_id": "c1", "idempotency_key": "k1", "total": 1})
    except DuplicateKeyError as e:
        return "caught: " + str(e)
`,
    [{ call: 'twice' }]
  )
  assert.match(sc.steps[0].value, /caught: duplicate value for unique field Orders.idempotency_key/)
})

test('a transaction rolls back when the block raises, and commits when it does not', async () => {
  const sc = await run(
    `
from katta import db
def seed(): 
    db("orders_db").Orders.insert({"id": "o1", "customer_id": "c1", "idempotency_key": "k1", "total": 1})
def failing():
    t = db("orders_db")
    with t.transaction():
        t.Orders.update("o1", status="paid")
        t.Orders.insert({"id": "o2", "customer_id": "c2", "idempotency_key": "k2", "total": 2})
        raise ValueError("boom")
def ok():
    t = db("orders_db")
    with t.transaction():
        t.Orders.insert({"id": "o3", "customer_id": "c3", "idempotency_key": "k3", "total": 3})
def state():
    t = db("orders_db").Orders
    return [t.get("o1").status, t.get("o2"), t.get("o3").id, len(t.find())]
`,
    ['seed', 'failing', 'ok', 'state'].map((call) => ({ call }))
  )
  assert.equal(sc.steps[1].error.message, 'boom', 'the exception reaches the caller unchanged')
  const stateStep = sc.steps[3]
  // a runtime error ends the scenario, so run the check in a second scenario that catches it
  assert.equal(sc.status, 'runtime_error')
  assert.equal(stateStep, undefined)
  const sc2 = await run(
    `
from katta import db
def go():
    t = db("orders_db")
    t.Orders.insert({"id": "o1", "customer_id": "c1", "idempotency_key": "k1", "total": 1})
    try:
        with t.transaction():
            t.Orders.update("o1", status="paid")
            t.Orders.insert({"id": "o2", "customer_id": "c2", "idempotency_key": "k2", "total": 2})
            raise ValueError("boom")
    except ValueError:
        pass
    with t.transaction():
        t.Orders.insert({"id": "o3", "customer_id": "c3", "idempotency_key": "k3", "total": 3})
    o = t.Orders
    return [o.get("o1").status, o.get("o2"), o.get("o3").id, len(o.find())]
`,
    [{ call: 'go' }]
  )
  assert.deepEqual(sc2.steps[0].value, ['new', null, 'o3', 2])
})

test('update_if is a compare-and-set that only the transactional kinds have', async () => {
  const sc = await run(
    `
from katta import db
def go():
    t = db("orders_db").Orders
    t.insert({"id": "o1", "customer_id": "c1", "idempotency_key": "k1", "total": 1})
    return [t.update_if("o1", expect={"status": "paid"}, status="shipped"), t.update_if("o1", expect={"status": "new"}, status="paid"), t.get("o1").status]
`,
    [{ call: 'go' }]
  )
  assert.deepEqual(sc.steps[0].value, [false, true, 'paid'])
})

test('any other operation on a store is an AttributeError naming the kind, in every kind', async () => {
  const kv = { name: 'sessions', kind: 'store', store: 'key-value-store' }
  const wide = { name: 'events', kind: 'store', store: 'wide-column-database' }
  const files = { 'sessions.py': ORDERS_DB, 'events.py': ORDERS_DB }
  const steps = ['kv_insert', 'wide_update_if', 'wide_tx', 'kv_put', 'op_on_store', 'no_table'].map((c) => ({ call: c }))
  const source = `
from katta import db
def kv_insert():
    db("sessions").Orders.insert({})
def wide_update_if():
    db("events").Orders.update_if("a", expect={}, status="x")
def wide_tx():
    db("events").transaction()
def kv_put():
    t = db("sessions").Orders
    t.put({"id": "a", "customer_id": "c", "idempotency_key": "k", "total": 1})
    t.put({"id": "a", "customer_id": "c", "idempotency_key": "k", "total": 2})
    return [t.get("a").total, t.delete("a"), t.get("a")]
def op_on_store():
    db("sessions").insert({})
def no_table():
    db("sessions").Missing
`
  const r = await judge({
    files: { 'svc.py': source, ...files, ...FILES },
    parts: [{ name: 'svc', kind: 'service' }, kv, wide, ...PARTS],
    scenarios: steps.map((s) => ({ id: s.call, steps: [s] }))
  })
  const byId = Object.fromEntries(r.scenarios.map((s) => [s.id, s.steps[0]]))
  assert.match(byId.kv_insert.error.message, /key-value-store store 'sessions' has no operation 'insert' \(it has put, get, delete\)/)
  assert.match(byId.wide_update_if.error.message, /wide-column-database store 'events' has no operation 'update_if'/)
  assert.match(byId.wide_tx.error.message, /wide-column-database store 'events' has no operation 'transaction'/)
  assert.equal(byId.kv_put.error, undefined)
  assert.deepEqual(byId.kv_put.value, [2, true, null])
  assert.match(byId.op_on_store.error.message, /key-value-store store 'sessions' has no operation 'insert'; operations belong to its tables/)
  assert.match(byId.no_table.error.message, /has no table 'Missing' \(it has Orders\)/)
  assert.equal(byId.kv_insert.error.type, 'AttributeError')
})

test('a cache has a TTL on the virtual clock and evicts at max_items', async () => {
  const sc = await run(
    `
from katta import cache
def fill():
    c = cache("menu_cache")
    c.set("a", {"v": 1})
    c.set("b", 2, ttl=5)
    c.set("c", 3)
    return [c.get("a"), c.get("b"), c.get("c")]
def read():
    c = cache("menu_cache")
    return [c.get("b"), c.get("c")]
`,
    [{ call: 'fill' }, { advance: '6s' }, { call: 'read' }, { advance: '61s' }, { call: 'read' }]
  )
  // max_items is 2, so setting c evicted a (the least recently used)
  assert.deepEqual(sc.steps[0].value, [null, 2, 3])
  assert.deepEqual(sc.steps[2].value, [null, 3], 'b had a ttl of 5 s')
  assert.deepEqual(sc.steps[4].value, [null, null], 'c had the file ttl of 60 s')
})

test('publish waits for deliver; a queue gives each message to one consumer and handlers can publish more', async () => {
  const sc = await run(
    `
from katta import publish, on, db, cache
def start():
    publish("order_events", {"n": 1})
    publish("order_events", {"n": 2})
@on("order_events")
def handle(msg):
    cache("menu_cache").set("seen" + str(msg.n), True)
    if msg.n == 1:
        publish("order_events", {"n": 3})
def seen():
    c = cache("menu_cache")
    return [c.get("seen1"), c.get("seen3")]
`,
    [{ call: 'start' }, { call: 'seen' }, { deliver: true }, { call: 'seen' }]
  )
  assert.deepEqual(sc.steps[1].value, [null, null], 'nothing is handled before deliver')
  assert.equal(sc.steps[2].value.delivered, 3, 'two messages and the one a handler published')
  assert.equal(sc.pending, 0)
  assert.equal(sc.steps[3].ok, true)
})

test('a topic can be told to deliver twice, and deliver stops at 1,000 messages', async () => {
  const handler = `
from katta import on, publish, call
counter_name = "x"
@on("order_events")
def handle(msg):
    publish("order_events", {"again": True})
def start(loop):
    publish("order_events", {"loop": loop})
`
  const dup = await run(
    `
from katta import publish, on, external
def start():
    publish("order_events", {"a": 1})
@on("order_events")
def handle(msg):
    external("push").send("m")
`,
    [{ fault: 'duplicate_delivery', topic: 'order_events' }, { call: 'start' }, { deliver: true }]
  )
  assert.equal(dup.externalCalls.push.length, 2)
  const loop = await run(handler, [{ call: 'start', args: [true] }, { deliver: true }])
  assert.equal(loop.status, 'runtime_error')
  assert.equal(loop.steps[1].error.type, 'DeliverLimit')
})

test('pubsub gives a message to every consumer', async () => {
  const sc = await judge({
    files: {
      'a.py': 'from katta import on, external\n@on("news")\ndef got(m):\n    external("push").send("a")\n',
      'b.py': 'from katta import on, external, publish\n@on("news")\ndef got(m):\n    external("push").send("b")\ndef go():\n    publish("news", {})\n',
      'news.py': TOPIC
    },
    parts: [{ name: 'a', kind: 'service' }, { name: 'b', kind: 'service' }, { name: 'news', kind: 'topic', mode: 'pubsub' }, { name: 'push', kind: 'external', mock: 'push' }],
    scenarios: [{ id: 's', steps: [{ call: 'go' }, { deliver: true }] }]
  })
  assert.equal(sc.scenarios[0].externalCalls.push.length, 2)
})

test('copies are called round robin, so state kept in a Python global is split, and restart_services clears it', async () => {
  const src = `
counter = 0
def bump():
    global counter
    counter += 1
    return counter
`
  const sc = await run(src, [{ call: 'bump' }, { call: 'bump' }, { call: 'bump' }, { call: 'bump' }, { fault: 'restart_services' }, { call: 'bump' }])
  // two copies: calls 1,3 hit copy 0 and calls 2,4 hit copy 1, so each global reaches 2; after a restart both are fresh
  assert.deepEqual(values(sc).map((v) => (v === null ? null : v)), [1, 1, 2, 2, null, 1])
})

test('every scenario starts from a fresh world: stores, caches, ids, clock and module globals', async () => {
  const src = `
from katta import db, cache, new_id, now
counter = 0
def go():
    global counter
    counter += 1
    t = db("orders_db").Orders
    n = len(t.find())
    t.insert({"id": new_id(), "customer_id": "c", "idempotency_key": str(n), "total": 1})
    cache("menu_cache").set("k", n)
    return [n, counter, new_id(), now()]
`
  const r = await judge({ files: { 'svc.py': src, ...FILES }, parts: [{ name: 'svc', kind: 'service' }, ...PARTS], scenarios: [{ id: 'a', steps: [{ call: 'go' }, { call: 'go' }] }, { id: 'b', steps: [{ call: 'go' }, { advance: '1h' }, { call: 'go' }] }] })
  const a = r.scenarios[0].steps.map((s) => s.value)
  const b = r.scenarios[1].steps.map((s) => s.value)
  assert.deepEqual(a[0], b[0], 'the same first step in both scenarios: nothing carried over')
  assert.equal(a[0][0], 0)
  assert.equal(a[1][0], 1)
  assert.equal(b[2][3], a[0][3] + 3600, 'the clock moves only by advance')
})

test('schedules fire, in time order, with the clock at their time, when "advance" passes them', async () => {
  const sc = await run(
    `
from katta import Every, publish, now, cache
def tick():
    cache("menu_cache").set("last", now())
    cache("menu_cache").get("last")
def last():
    return cache("menu_cache").get("last")
`,
    [{ advance: '14m' }, { call: 'last' }, { advance: '31m' }, { call: 'last' }],
    {
      // a long ttl so the value written at 10 minutes is still there to read at 14
      files: { 'menu_cache.py': 'from katta import Cache\ncache = Cache(ttl_seconds=7200, eviction="lru", max_items=10)\n', 'every.py': 'from katta import Every\nschedule = Every(minutes=5, call=("svc", "tick"))\n' },
      parts: [{ name: 'every', kind: 'schedule' }]
    }
  )
  assert.equal(sc.steps[0].value.fires, 2, '5 and 10 minutes')
  assert.equal(sc.steps[1].value, 1767225600 + 600, 'the clock stood at 10 min while the schedule ran')
  assert.equal(sc.steps[2].value.fires, 7, '15, 20, ... 45 minutes')
  assert.equal(sc.steps[3].value, 1767225600 + 2700)
})

test('an external service is scriptable: a declined card is an answer, a timeout is an exception', async () => {
  const src = `
from katta import external, UserError, ExternalTimeout
def pay(k):
    try:
        r = external("payments").charge("c1", 25, k)
    except ExternalTimeout:
        raise UserError("payment_timeout")
    if not r.ok:
        raise UserError("payment_failed")
    return r.payment_id
`
  const sc = await run(src, [{ call: 'pay', args: ['k1'] }, { fault: 'external', name: 'payments', fn: 'charge', behaviour: 'decline' }, { call: 'pay', args: ['k2'] }, { expect: { error: 'payment_failed' } }, { fault: 'external', name: 'payments', fn: 'charge', behaviour: 'timeout' }, { call: 'pay', args: ['k3'] }, { expect: { error: 'payment_timeout' } }])
  // the two UserErrors are looked at with `expect`, because a test that goes on without looking at one is a wrong answer (JUDGE.md deviation, step 2)
  assert.equal(sc.steps[0].value, 'pay_1')
  assert.equal(sc.steps[2].error.code, 'payment_failed')
  assert.equal(sc.steps[5].error.code, 'payment_timeout')
  assert.equal(sc.status, 'completed', 'a UserError is an answer the test can expect, not a failure of the scenario')
  assert.equal(sc.externalCalls.payments.length, 3)
})

test('call() reaches another service, exceptions cross as RemoteError keeping type and frames, a UserError crosses as a UserError', async () => {
  const sc = await judge({
    files: {
      'front.py': 'from katta import call, UserError\ndef go():\n    return call("back", "double", 21)\ndef boom():\n    return call("back", "explode")\ndef refuse():\n    try:\n        call("back", "no")\n    except UserError as e:\n        return e.code\ndef catch():\n    try:\n        call("back", "explode")\n    except Exception as e:\n        return [type(e).__name__, str(e)]\n',
      'back.py': 'from katta import UserError\ndef double(n):\n    return n * 2\ndef explode():\n    raise KeyError("missing")\ndef no():\n    raise UserError("not_allowed")\n'
    },
    parts: [{ name: 'front', kind: 'service' }, { name: 'back', kind: 'service' }],
    scenarios: [{ id: 'a', steps: [{ call: 'go' }, { call: 'refuse' }, { call: 'catch' }, { call: 'boom' }] }]
  })
  const steps = r2(sc)
  assert.equal(steps[0].value, 42)
  assert.equal(steps[1].value, 'not_allowed')
  assert.deepEqual(steps[2].value, ['RemoteError', "'missing'"])
  assert.equal(steps[3].error.type, 'KeyError')
  assert.deepEqual(steps[3].error.traceback.map((f) => `${f.file}:${f.line}`), ['back.py:5', 'front.py:5'], 'the callee frame first, then the caller')
  assert.equal(sc.scenarios[0].counts.byPart.front.call, 4)
})
const r2 = (sc) => sc.scenarios[0].steps

test('call depth is limited to 20 and SDK calls to 10,000 a scenario', async () => {
  const deep = await judge({
    files: { 'a.py': 'from katta import call\ndef down(n):\n    return call("a", "down", n + 1)\n' },
    parts: [{ name: 'a', kind: 'service' }],
    scenarios: [{ id: 'd', steps: [{ call: 'down', args: [0] }] }]
  })
  assert.equal(deep.scenarios[0].steps[0].error.type, 'CallDepthError', 'the depth error is raised at the 21st call and passes up')
  assert.match(deep.scenarios[0].steps[0].error.message, /call depth 20 exceeded/)
  const many = await run('from katta import now\ndef spin():\n    for i in range(20000):\n        now()\n', [{ call: 'spin' }])
  assert.equal(many.status, 'tle')
  assert.equal(many.error.limit, 'sdk_calls')
})

test('values that cannot cross (a set, a datetime) are refused where they are sent, naming the type', async () => {
  const sc = await run('from katta import cache\ndef go():\n    cache("menu_cache").set("k", {1, 2})\n', [{ call: 'go' }])
  assert.equal(sc.steps[0].error.type, 'TypeError')
  assert.match(sc.steps[0].error.message, /set is not JSON-like/)
})

test('log output is kept for visible scenarios, capped at 64 KB, and dropped for hidden ones', async () => {
  const src = 'from katta import log\ndef go():\n    log("hello", 1)\n    print("printed")\n    log("x" * 100000)\n    return 1\n'
  const r = await judge({ files: { 'svc.py': src }, parts: [{ name: 'svc', kind: 'service' }], scenarios: [{ id: 'v', steps: [{ call: 'go' }] }, { id: 'h', hidden: true, steps: [{ call: 'go' }] }] })
  const [v, h] = r.scenarios
  assert.deepEqual(v.log.slice(0, 2), ['hello 1\n', 'printed\n'])
  assert.equal(v.log.join('').length, 65536)
  assert.deepEqual(h.log, [])
})

test('the contract module: record types check required fields, arguments arrive typed, extra fields are fine', async () => {
  const contract = { types: { OrderItem: { item_id: 'str', price: 'number', qty: 'int' }, Order: { id: 'str', items: 'list[OrderItem]' } } }
  const src = `
from contract import Order, OrderItem
def place(items):
    first = items[0]
    return [type(first).__name__, first.price, Order(id="o1", items=items, extra=1).items[0].qty]
def bad():
    return Order(id="o1")
`
  const sc = await runService(src, [['place', [{ item_id: 'b', price: 12.5, qty: 2 }]], ['bad']], { contract })
  assert.deepEqual(sc.steps[0].value, ['Record', 12.5, 2], 'without a signature the argument stays a plain record')
  const typed = await judge({ files: { 'svc.py': src }, parts: [{ name: 'svc', kind: 'service' }], contract, scenarios: [{ id: 's', steps: [{ call: 'place', args: [[{ item_id: 'b', price: 12.5, qty: 2 }]], sig: ['list[OrderItem]'] }, { call: 'bad' }] }] })
  assert.deepEqual(typed.scenarios[0].steps[0].value, ['OrderItem', 12.5, 2])
  assert.equal(typed.scenarios[0].steps[1].error.type, 'TypeError')
  assert.match(typed.scenarios[0].steps[1].error.message, /Order is missing items/)
})

test('"$name.field" in a step refers to a result remembered with "as"', async () => {
  const sc = await run('def make():\n    return {"id": "o1", "tags": ["a", "b"]}\ndef echo(x):\n    return x\n', [{ call: 'make', as: 'o1' }, { call: 'echo', args: ['$o1.id'] }, { call: 'echo', args: [{ t: '$o1.tags[1]' }] }])
  assert.equal(sc.steps[1].value, 'o1')
  assert.deepEqual(sc.steps[2].value, { t: 'b' })
})

test('a load error, a missing function and an unknown step are reported as data, not thrown', async () => {
  const load = await run('x = 1 / 0\ndef f(): return 1', [{ call: 'f' }])
  assert.equal(load.status, 'setup_error')
  assert.equal(load.error.type, 'ZeroDivisionError')
  assert.equal(load.error.during, 'load')
  assert.equal(load.error.traceback[0].line, 1)
  const missing = await run('def f(): return 1', [{ call: 'nope' }])
  assert.equal(missing.status, 'harness')
  assert.match(missing.error.message, /no service defines nope/)
  const unknown = await run('def f(): return 1', [{ teleport: 1 }])
  assert.equal(unknown.status, 'harness')
  assert.equal(outcome(unknown).error.kind, 'harness')
})

test('a file without a Cache line, or with two, is a setup error naming the file', async () => {
  const none = await run('def f(): return 1', [{ call: 'f' }], { files: { 'menu_cache.py': 'x = 1\n' } })
  assert.equal(none.status, 'setup_error')
  assert.match(none.error.message, /menu_cache.py must have exactly one Cache/)
})

// --- review findings: background UserErrors, schedule validation and cap, transaction ownership, nested contract types ---

// Why a helper: the schedule file of these tests only differs in the call it names and the period
const EVERY = (call, extra = 'seconds=10') => `from katta import Every\nschedule = Every(${extra}, call=${call})\n`

test('a UserError from a schedule during advance is recorded; the other schedules fire and the clock still reaches the target', async () => {
  // Why: the first run of tick raises an expected failure; advancing used to stop there, leaving the clock short and tock unrun
  const src = `
from katta import UserError, now, cache
def tick():
    raise UserError("tick_failed")
def tock():
    c = cache("menu_cache")
    c.set("n", (c.get("n") or 0) + 1)
def probe():
    return [now(), cache("menu_cache").get("n")]
`
  const sc = await run(src, [{ advance: '60s' }, { call: 'probe' }], {
    files: { 'menu_cache.py': 'from katta import Cache\ncache = Cache(ttl_seconds=7200, eviction="lru", max_items=10)\n', 'every.py': EVERY('("svc", "tick")'), 'every2.py': EVERY('("svc", "tock")', 'seconds=15') },
    parts: [{ name: 'every', kind: 'schedule' }, { name: 'every2', kind: 'schedule' }]
  })
  assert.equal(sc.status, 'completed')
  assert.equal(sc.steps[0].ok, true)
  assert.equal(sc.steps[0].value.fires, 6 + 4, 'every run of both schedules happened')
  assert.equal(sc.steps[0].value.userErrors.length, 6)
  assert.deepEqual({ part: sc.steps[0].value.userErrors[0].part, fn: sc.steps[0].value.userErrors[0].fn, code: sc.steps[0].value.userErrors[0].code }, { part: 'svc', fn: 'tick', code: 'tick_failed' })
  assert.deepEqual(sc.steps[1].value, [1767225600 + 60, 4], 'the clock is at the target and tock ran four times')
})

// Why: the first message's handler raises an expected failure; deliver used to return at once and leave the rest waiting
test('a UserError from a handler during deliver is recorded and the remaining messages are still delivered', async () => {
  const src = `
from katta import on, publish, UserError, cache
@on("order_events")
def handle(msg):
    if msg.n == 1:
        raise UserError("bad_message")
    cache("menu_cache").set("seen" + str(msg.n), True)
def start():
    for n in (1, 2, 3):
        publish("order_events", {"n": n})
def seen():
    c = cache("menu_cache")
    return [c.get("seen2"), c.get("seen3")]
`
  const sc = await run(src, [{ call: 'start' }, { deliver: true }, { call: 'seen' }])
  assert.equal(sc.status, 'completed')
  assert.equal(sc.steps[1].ok, true)
  assert.equal(sc.steps[1].value.delivered, 3)
  assert.deepEqual(sc.steps[1].value.userErrors.map((e) => [e.fn, e.code]), [['handle', 'bad_message']])
  assert.deepEqual(sc.steps[2].value, [true, true])
  assert.equal(sc.pending, 0)
})

// Why: Every(call=("unknown", ...)) used to crash the supervisor with a TypeError when it fired
test('a schedule that calls a part that is not a service is a setup error naming its file, not a crash', async () => {
  for (const [call, text] of [['("no_such_service", "tick")', /every.py: .* does not exist/], ['("orders_db", "tick")', /every.py: .* a store, not a service/]]) {
    const sc = await run('def tick():\n    return 1\n', [{ advance: '30s' }], { files: { 'every.py': EVERY(call) }, parts: [{ name: 'every', kind: 'schedule' }] })
    assert.equal(sc.status, 'setup_error', call)
    assert.equal(sc.error.type, 'SchemaError')
    assert.match(sc.error.message, text)
  }
})

// Why: 2,000 one-second runs is the test's doing; it was reported as the reader's Runtime Error
test('more schedule runs than the cap in one advance stop at the cap with a harness note, not a Runtime Error, and the schedule resumes after the step', async () => {
  const sc = await run('from katta import now\ndef tick():\n    return 1\ndef t():\n    return now()\n', [{ advance: '2000s' }, { call: 't' }, { advance: '10s' }], { files: { 'every.py': EVERY('("svc", "tick")', 'seconds=1') }, parts: [{ name: 'every', kind: 'schedule' }] })
  assert.equal(sc.status, 'completed', 'the reader is not at fault')
  assert.equal(sc.steps[0].ok, true)
  assert.equal(sc.steps[0].value.fires, 1000)
  assert.equal(sc.steps[0].value.capped, true)
  assert.equal(sc.steps[1].value, 1767225600 + 2000, 'the clock is at the target')
  assert.equal(sc.steps[2].value.fires, 10, 'the schedule moved past the target: the next advance does not catch up on the skipped runs')
  assert.equal(sc.notes.length, 1)
  assert.equal(sc.notes[0].kind, 'schedule_cap')
})

test('a service called inside another service\'s transaction keeps its own writes when the caller rolls back', async () => {
  // Why: B's insert is B's own and committed at once; A's rollback used to undo it too because it was recorded in A's log
  const a = `
from katta import db, call
def go():
    t = db("orders_db").Orders
    try:
        with db("orders_db").transaction():
            t.insert({"id": "oa", "customer_id": "c1", "idempotency_key": "ka", "total": 1})
            call("b", "add")
            raise ValueError("boom")
    except ValueError:
        pass
    return [t.get("oa"), t.get("ob") is not None, t.get("ob2") is not None]
`
  const b = `
from katta import db
def add():
    t = db("orders_db").Orders
    t.insert({"id": "ob", "customer_id": "c2", "idempotency_key": "kb", "total": 2})
    with db("orders_db").transaction():
        t.insert({"id": "ob2", "customer_id": "c3", "idempotency_key": "kb2", "total": 3})
`
  const sc = await run(a, [{ call: 'go' }], { files: { 'b.py': b }, parts: [{ name: 'b', kind: 'service' }] })
  assert.equal(sc.status, 'completed', JSON.stringify(sc.error))
  assert.deepEqual(sc.steps[0].value, [null, true, true], "A's insert is gone; B's autocommitted insert and B's own committed transaction stay")
})

// Why: order.items[0] used to stay a bare Record, so isinstance(item, OrderItem) was False for anything inside a record
test('nested contract types are converted all the way down: list of records, a record in a record, optional ones, and built records', async () => {
  const contract = { types: { OrderItem: { item_id: 'str', qty: 'int' }, Order: { id: 'str', items: 'list[OrderItem]', gift: 'Optional[OrderItem]' }, Batch: { orders: 'list[Order]', first: 'Order' } } }
  const src = `
from contract import Order, OrderItem, Batch
def check(batch):
    o = batch.orders[0]
    built = Order(id="o9", items=[{"item_id": "z", "qty": 1}], gift=None)
    return [
        isinstance(batch, Batch), isinstance(o, Order), isinstance(o.items[0], OrderItem), type(o.items[0]).__name__,
        isinstance(o.gift, OrderItem), isinstance(batch.first.items[1], OrderItem), o.items[0].qty,
        isinstance(built.items[0], OrderItem), built.gift is None,
    ]
def one(order):
    return [isinstance(order.items[0], OrderItem), isinstance(order.gift, OrderItem)]
`
  const order = { id: 'o1', items: [{ item_id: 'a', qty: 2 }, { item_id: 'b', qty: 3 }], gift: { item_id: 'g', qty: 1 } }
  const r = await judge({ files: { 'svc.py': src }, parts: [{ name: 'svc', kind: 'service' }], contract, scenarios: [{ id: 's', steps: [{ call: 'check', args: [{ orders: [order], first: order }], sig: ['Batch'] }, { call: 'one', args: [{ ...order, gift: null }], sig: ['Order'] }] }] })
  assert.equal(r.scenarios[0].status, 'completed', JSON.stringify(r.scenarios[0].error))
  assert.deepEqual(r.scenarios[0].steps[0].value, [true, true, true, 'OrderItem', true, true, 2, true, true])
  assert.deepEqual(r.scenarios[0].steps[1].value, [true, false], 'an absent optional stays None')
})

// --- second review: caps counted at the start of every op, load-time calls, cache ttl and extra arguments ---

// Why: ops that threw before they were tallied (a failing insert) and ops that were never tallied (log, a transaction)
// let a loop of them run to the line budget or the backstop instead of ending at the SDK cap
test('every bridge op counts toward the SDK cap and the trace, even one that fails: a failing insert, log and a transaction', async () => {
  const body = (loop) => `from katta import db, log\ndef spin():\n${loop}\n`
  const loops = {
    'failing inserts': '    t = db("orders_db").Orders\n    for i in range(20000):\n        try:\n            t.insert({"id": "x"})\n        except Exception:\n            pass',
    log: '    for i in range(20000):\n        log("x")',
    transactions: '    s = db("orders_db")\n    for i in range(6000):\n        with s.transaction():\n            pass'
  }
  for (const [what, loop] of Object.entries(loops)) {
    const sc = await run(body(loop), [{ call: 'spin' }])
    assert.equal(sc.status, 'tle', what)
    assert.equal(sc.error.limit, 'sdk_calls', `${what} end at the SDK cap`)
  }
  const one = await run(
    'from katta import db, log\ndef go():\n    try:\n        db("orders_db").Orders.insert({"id": "x"})\n    except Exception:\n        pass\n    log("hi")\n    with db("orders_db").transaction():\n        pass\n',
    [{ call: 'go' }]
  )
  const ops = one.trace.map((e) => e.op)
  assert.deepEqual(ops, ['db_open', 'db_write', 'log', 'tx', 'tx'], 'the failed insert, the log call and the transaction are all in the trace')
  assert.equal(one.counts.sdkCalls, 5)
  assert.equal(one.counts.byPart.svc.db_write, 1)
})

test('a call at import time to a service that is not loaded yet is the reader\'s error, not a harness bug', async () => {
  // a.py loads before b.py (names in order), so b is not there when a's top level calls it
  const r = await judge({
    files: { 'a.py': 'from katta import call\ncall("b", "f")\ndef g():\n    return 1\n', 'b.py': 'def f():\n    return 2\n' },
    parts: [{ name: 'a', kind: 'service' }, { name: 'b', kind: 'service' }],
    scenarios: [{ id: 's', steps: [{ call: 'g' }] }]
  })
  assert.equal(r.internalError, null, 'not reported as a bug in the judge')
  assert.equal(r.scenarios[0].status, 'setup_error')
  assert.equal(r.scenarios[0].error.type, 'KattaError')
  assert.match(r.scenarios[0].error.message, /service b is not loaded yet/)
  // a service calling itself while it loads: its first copy is not loaded either
  const self = await judge({
    files: { 'a.py': 'from katta import call\ncall("a", "g")\ndef g():\n    return 1\n' },
    parts: [{ name: 'a', kind: 'service' }],
    scenarios: [{ id: 's', steps: [{ call: 'g' }] }]
  })
  assert.equal(self.internalError, null)
  assert.match(self.scenarios[0].error.message, /service a is not loaded yet/)
})

test('a call at import time that the round robin sends to a copy that has not finished loading is refused too', async () => {
  // The cache tells the second copy from the first: copy 0 only sets the flag; copy 1, while it loads, calls its own
  // service twice. The first call goes to copy 0 (loaded), the second to copy 1, which is still importing.
  const src = 'from katta import call, cache\nc = cache("menu_cache")\nif c.get("loaded"):\n    call("svc", "g")\n    call("svc", "g")\nc.set("loaded", True)\ndef g():\n    return 1\n'
  const sc = await run(src, [{ call: 'g' }])
  assert.equal(sc.status, 'setup_error')
  assert.equal(sc.error.copy, 1)
  assert.match(sc.error.message, /service svc is not loaded yet/)
})

test('a ttl that is not a positive number is a ValueError the reader can catch; the cache is untouched', async () => {
  const sc = await run(
    `
from katta import cache
def bad():
    c = cache("menu_cache")
    out = []
    for ttl in ["5", True, 0, -1]:
        try:
            c.set("k", 1, ttl=ttl)
            out.append("stored")
        except ValueError as e:
            out.append(type(e).__name__)
    return [out, c.get("k")]
def good():
    c = cache("menu_cache")
    c.set("k", 1, ttl=2.5)
    return c.get("k")
`,
    [{ call: 'bad' }, { call: 'good' }]
  )
  assert.deepEqual(sc.steps[0].value, [['ValueError', 'ValueError', 'ValueError', 'ValueError'], null])
  assert.equal(sc.steps[1].value, 1)
})

test('arguments beyond the contract signature are passed on, not dropped', async () => {
  const contract = { types: { OrderItem: { item_id: 'str', qty: 'int' } } }
  const src = 'def f(item, extra):\n    return [type(item).__name__, extra]\n'
  const r = await judge({ files: { 'svc.py': src }, parts: [{ name: 'svc', kind: 'service' }], contract, scenarios: [{ id: 's', steps: [{ call: 'f', args: [{ item_id: 'a', qty: 1 }, 'more'], sig: ['OrderItem'] }] }] })
  assert.equal(r.scenarios[0].status, 'completed', JSON.stringify(r.scenarios[0].error))
  assert.deepEqual(r.scenarios[0].steps[0].value, ['OrderItem', 'more'], 'the second argument reached the function')
})

test('an exception whose __str__ raises is a normal Runtime Error, with a fixed text in place of its message', async () => {
  // Why: describing the failure called str() on the reader's exception outside any guard, so its __str__ failing made the
  // whole submission fail as a harness error instead of giving the verdict for that one step
  const sc = await run('class E(Exception):\n    def __str__(self):\n        raise ValueError()\ndef f():\n    raise E()\ndef g():\n    return 1\n', [{ call: 'f' }, { call: 'g' }])
  assert.equal(sc.status, 'runtime_error')
  assert.equal(sc.steps[0].error.type, 'E')
  assert.match(sc.steps[0].error.message, /str\(\) failed/)
})

test('a UserError message whose __str__ never ends is the line limit verdict, not a crash and not a success', async () => {
  // Why: the line budget trips inside the harness's own str() of the message; that must still end the step as over the limit
  const src = 'from katta import UserError\nclass M:\n    def __str__(self):\n        while True:\n            pass\ndef f():\n    raise UserError("c", M())\n'
  const sc = await run(src, [{ call: 'f' }])
  assert.equal(sc.status, 'tle')
  assert.equal(sc.error.limit, 'scenario')
})

test('storing too much through the bridge is Memory Limit Exceeded quickly, whatever the wasm memory says', async () => {
  // Why: rows live in the main process, outside the wasm count; 200 inserts of 1 MB (200 MB) once grew it by GBs and the
  // process was OOM-killed with no verdict. The budget (128 MB of bridge messages per scenario) ends it first.
  const src = 'from katta import db\ndef fill():\n    for i in range(200):\n        db("orders_db").Orders.insert({"id": str(i), "customer_id": "c", "idempotency_key": str(i), "total": 1.0, "blob": "x" * 1000000})\n    return "done"\n'
  const t0 = Date.now()
  const sc = await run(src, [{ call: 'fill' }])
  assert.equal(sc.status, 'mle', JSON.stringify(sc.error))
  assert.ok(Date.now() - t0 < 20000, 'the budget stops it long before the backstop')
})

test('one bridge message over the size cap is Memory Limit Exceeded, and a small budget option ends a modest loop the same way', async () => {
  // Why the option: it lets the budget itself be tested with small values; the cap is the one the constants set
  const big = 'from katta import cache\ndef f():\n    cache("menu_cache").set("k", "x" * 20000000)\n'
  assert.equal((await run(big, [{ call: 'f' }])).status, 'mle')
  const small = 'from katta import cache\ndef f():\n    for i in range(50):\n        cache("menu_cache").set("k" + str(i), "x" * 1000)\n    return 1\n'
  assert.equal((await run(small, [{ call: 'f' }])).status, 'completed', 'under the default budget')
  assert.equal((await run(small, [{ call: 'f' }], { options: { supervisorMemoryBytes: 10000 } })).status, 'mle')
})

test('a mutable default of a table field is copied for every row', async () => {
  // Why: the default list was stored as it was, one object in every row, so appending to one row's list changed them all
  const src = 'from katta import Table, key\nclass T(Table):\n    id: int = key()\n    tags: list = []\ndef f():\n    a = T(id=1)\n    a.tags.append("x")\n    return [T(id=2).tags, a.tags]\n'
  const sc = await run(src, [{ call: 'f' }])
  assert.deepEqual(sc.steps[0].value, [[], ['x']], JSON.stringify(sc.steps[0].error))
})

test('a rollback after a called service deleted or changed the same row completes, and that service\'s write stands', async () => {
  // Regression: A's undo of its insert removed a row B had already deleted, and the harness failed (judge_failed) on
  // the missing row; and A's undo of an update overwrote B's later committed update. run() asserts internalError is null.
  const b = 'from katta import db\ndef remove(i):\n    db("orders_db").Orders.delete(i)\ndef pay(i):\n    db("orders_db").Orders.update(i, status="paid")\n'
  const a = `
from katta import call, db
def row(i):
    return {"id": i, "customer_id": "c1", "idempotency_key": "k" + i, "total": 1}
def deleted():
    t = db("orders_db")
    try:
        with t.transaction():
            t.Orders.insert(row("o1"))
            call("b", "remove", "o1")
            raise ValueError("boom")
    except ValueError:
        pass
    return [t.Orders.get("o1"), len(t.Orders.find(customer_id="c1"))]
def updated():
    t = db("orders_db")
    try:
        with t.transaction():
            t.Orders.insert(row("o2"))
            call("b", "pay", "o2")
            raise ValueError("boom")
    except ValueError:
        pass
    return [t.Orders.get("o2").status, len(t.Orders.find(customer_id="c1"))]
`
  const sc = await run(a, [{ call: 'deleted' }, { call: 'updated' }], { files: { 'b.py': b }, parts: [{ name: 'b', kind: 'service' }] })
  assert.deepEqual(values(sc), [[null, 0], ['paid', 1]])
})

test('update_if with something that is not a dict is a SchemaError on the reader\'s line, not a bug in the judge', async () => {
  // Regression: update_if("o1", None, status="paid") reached Object.keys(null); run() asserts internalError is null
  const src = 'from katta import db\ndef go():\n    t = db("orders_db").Orders\n    t.insert({"id": "o1", "customer_id": "c1", "idempotency_key": "k1", "total": 1})\n    t.update_if("o1", None, status="paid")\n'
  const sc = await run(src, [{ call: 'go' }])
  assert.equal(sc.steps[0].error.type, 'SchemaError')
  assert.equal(sc.steps[0].error.traceback[0].file, 'svc.py')
  assert.equal(sc.steps[0].error.traceback[0].line, 5)
  assert.equal(sc.status, 'runtime_error')
})

test('a dict key in a different order is the same unique value, index value and cache key', async () => {
  // Regression: keys were JSON.stringify, so {city, zip} and {zip, city} were two keys
  const files = { 'places_db.py': 'from katta import Table, key, index, unique\nclass Places(Table):\n    id: str = key()\n    addr: dict = unique()\n' }
  const src = `
from katta import db, cache, DuplicateKeyError
def go():
    t = db("places_db").Places
    t.insert({"id": "p1", "addr": {"city": "Pune", "zip": "411001"}})
    try:
        t.insert({"id": "p2", "addr": {"zip": "411001", "city": "Pune"}})
        dup = "accepted"
    except DuplicateKeyError:
        dup = "refused"
    found = [r.id for r in t.find(addr={"zip": "411001", "city": "Pune"})]
    c = cache("menu_cache")
    c.set({"a": 1, "b": 2}, "v")
    return [dup, found, c.get({"b": 2, "a": 1})]
`
  const sc = await run(src, [{ call: 'go' }], { files, parts: [{ name: 'places_db', kind: 'store', store: 'sql-database' }] })
  assert.deepEqual(values(sc), [['refused', ['p1'], 'v']])
})

test('restart_services loads the services in the same order as the first load, whatever order the parts were given in', async () => {
  // Regression: a restart loaded in the order the parts were listed, so b (which calls a while it imports) ran before a
  // was loaded and the restart failed with a runtime error although the first load had worked
  const files = {
    'a.py': 'def f():\n    return 1\n',
    'b.py': 'from katta import call\nBOOT = call("a", "f")\ndef g():\n    return BOOT\n'
  }
  const sc = await judge({
    files,
    parts: [{ name: 'b', kind: 'service' }, { name: 'a', kind: 'service' }], // b listed first
    scenarios: [{ id: 's', steps: [{ call: 'g' }, { fault: 'restart_services' }, { call: 'g' }] }]
  })
  assert.equal(sc.internalError, null)
  const s = sc.scenarios[0]
  assert.equal(s.status, 'completed', JSON.stringify(s.error || s.steps))
  assert.deepEqual(s.steps.filter((x) => x.type === 'call').map((x) => x.value), [1, 1])
})
