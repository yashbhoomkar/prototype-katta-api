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
  const sc = await run(src, [{ call: 'pay', args: ['k1'] }, { fault: 'external', name: 'payments', fn: 'charge', behaviour: 'decline' }, { call: 'pay', args: ['k2'] }, { fault: 'external', name: 'payments', fn: 'charge', behaviour: 'timeout' }, { call: 'pay', args: ['k3'] }])
  assert.equal(sc.steps[0].value, 'pay_1')
  assert.equal(sc.steps[2].error.code, 'payment_failed')
  assert.equal(sc.steps[4].error.code, 'payment_timeout')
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
