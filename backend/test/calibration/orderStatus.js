// Calibration designs for content/judges/order-status-updates.json (JUDGE.md 8.4): a reference design, the starting design and wrong designs
// Why this file exists: a judge file is only trustworthy if a design known to be right is Accepted and each known mistake gets exactly its verdict
// and test, so the judge file's tests and caps are measured against real designs, not guessed. It is test code: nothing here is served to readers.
const path = require('path')
const { loadComponents } = require('../../services/componentStore')
const { templateFiles } = require('./kit')

const lookup = loadComponents(path.join(__dirname, '..', '..', '..', 'content', 'components.json')).lookup
const SLUG = 'order-status-updates'

// one node helper so a design reads as the picture it describes
const node = (id, component, extra = {}) => ({ id, component, pos: [0, 0, 0], ...extra })

// The reference canvas: two zones, each with a server of the order service and one of the notifier, a SQL database with a replica and a two-node
// status cache outside the zones, so every part on a request path survives losing one unit or one whole zone (JUDGE.md 5.5)
const canvas = () => ({
  v: 1,
  nodes: [
    node('app', 'client', { app: 'customer_app' }),
    node('courier', 'client', { app: 'courier_app' }),
    node('lb', 'load-balancer'),
    node('api1', 'server', { file: 'customer_service.py', parent: 'za', props: { instances: 5 } }),
    node('api2', 'server', { file: 'customer_service.py', parent: 'zb', props: { instances: 5 } }),
    node('cs1', 'server', { file: 'courier_service.py', parent: 'za', props: { instances: 2 } }),
    node('cs2', 'server', { file: 'courier_service.py', parent: 'zb', props: { instances: 2 } }),
    node('db', 'sql-database', { file: 'orders_db.py', props: { replicas: 1 } }),
    node('sc', 'cache', { file: 'status_cache.py', props: { nodes: 2 } }),
    node('q', 'queue', { file: 'status_events.py' }),
    node('notif', 'server', { file: 'notifier.py', parent: 'za' }),
    node('notif2', 'server', { file: 'notifier.py', parent: 'zb' }),
    node('push', 'external-service', { label: 'Push' }),
  ],
  groups: [
    { id: 'za', kind: 'zone', label: 'Zone A', pos: [0, 0, 0], size: [1, 1] },
    { id: 'zb', kind: 'zone', label: 'Zone B', pos: [0, 0, 0], size: [1, 1] },
  ],
  edges: [
    ['app', 'lb'], ['courier', 'lb'], ['lb', 'api1'], ['lb', 'api2'], ['lb', 'cs1'], ['lb', 'cs2'],
    ['api1', 'db'], ['api2', 'db'], ['api1', 'sc'], ['api2', 'sc'], ['cs1', 'db'], ['cs2', 'db'], ['cs1', 'sc'], ['cs2', 'sc'], ['cs1', 'q'], ['cs2', 'q'],
    ['q', 'notif'], ['q', 'notif2'], ['notif', 'push'], ['notif2', 'push'], ['notif', 'db'], ['notif2', 'db'],
  ].map(([from, to]) => ({ from, to })),
})

// the customer's side: placing an order and reading it. STEPS is repeated in the courier's file because a service file may only import the SDK and the standard library
const CUSTOMER = `from katta import db, cache, new_id, UserError

STEPS = ["placed", "preparing", "picked_up", "on_the_way", "delivered"]


def _status(order):
    return {"order_id": order["id"], "status": order["status"], "seq": STEPS.index(order["status"]) + 1}


def place_order(customer_id, restaurant_id, idempotency_key):
    # a retried request (the customer's connection dropped) must find the order it already made, not make a second one
    orders = db("orders_db")
    seen = orders.Orders.find_one(idempotency_key=idempotency_key)
    if seen:
        return _status(seen)
    order = {"id": new_id(), "customer_id": customer_id, "restaurant_id": restaurant_id,
             "status": "placed", "idempotency_key": idempotency_key}
    orders.Orders.insert(order)
    # the first event of the history; nobody needs to be notified that the order they just placed was placed
    orders.StatusEvents.insert({"id": new_id(), "order_id": order["id"], "status": "placed", "seq": 1, "notified": True})
    return _status(order)


def get_status(order_id):
    # the most-read call: served from the cache, filled from the database on a miss
    statuses = cache("status_cache")
    hit = statuses.get(order_id)
    if hit is not None:
        return hit
    order = db("orders_db").Orders.get(order_id)
    if order is None:
        raise UserError("not_found")
    result = _status(order)
    statuses.set(order_id, result)
    return result


def get_history(order_id):
    events = db("orders_db").StatusEvents.find(order_id=order_id)
    return {"order_id": order_id, "events": [{"status": e["status"], "seq": e["seq"]} for e in sorted(events, key=lambda e: e["seq"])]}
`

// the courier's side: moving an order one step forward, which is also what tells the customer
const COURIER = `from katta import db, cache, publish, new_id, UserError

STEPS = ["placed", "preparing", "picked_up", "on_the_way", "delivered"]


def update_status(order_id, status):
    orders = db("orders_db")
    order = orders.Orders.get(order_id)
    if order is None:
        raise UserError("not_found")
    here = STEPS.index(order["status"])
    if status == order["status"]:
        # the courier app retried: the change is already made, so it is neither stored nor announced again
        return {"order_id": order_id, "status": status, "seq": here + 1}
    if status not in STEPS or STEPS.index(status) != here + 1:
        raise UserError("bad_transition")
    seq = here + 2
    event = {"id": new_id(), "order_id": order_id, "status": status, "seq": seq, "notified": False}
    # update_if so two updates racing on one order cannot both win
    orders.Orders.update_if(order_id, expect={"status": order["status"]}, status=status)
    orders.StatusEvents.insert(event)
    # the cached status is dropped so the customer never sees the old one after the change
    cache("status_cache").delete(order_id)
    publish("status_events", {"event_id": event["id"]})
    return {"order_id": order_id, "status": status, "seq": seq}
`

const NOTIFIER = `from katta import db, external, on


@on("status_events")
def on_status_event(msg):
    # a message can arrive twice (the topic is at-least-once), so the event records whether the customer was told
    events = db("orders_db").StatusEvents
    event = events.get(msg["event_id"])
    if event is None or event["notified"]:
        return
    external("push").send(event["order_id"])
    events.update(event["id"], notified=True)
`

const SCHEMA = `from katta import Table, key, index, unique


class Orders(Table):
    id: str = key()
    customer_id: str = index()
    idempotency_key: str = unique()
    restaurant_id: str
    status: str


class StatusEvents(Table):
    id: str = key()
    order_id: str = index()
    status: str
    seq: int
    notified: bool
`

const SOURCES = {
  'customer_service.py': CUSTOMER,
  'courier_service.py': COURIER,
  'orders_db.py': SCHEMA,
  'status_cache.py': 'from katta import Cache\n\n# sized for the orders being watched at once, and short-lived because a status is only true until the next change\ncache = Cache(ttl_seconds=30, eviction="lru", max_items=1_000_000)\n',
  'status_events.py': 'from katta import Topic\n\ntopic = Topic(delivery="at_least_once")\n',
  'notifier.py': NOTIFIER,
}

// which template each file starts as (its part decides, JUDGE.md 3)
const KINDS = { 'customer_service.py': 'service', 'courier_service.py': 'service', 'orders_db.py': 'schema', 'status_cache.py': 'cache', 'status_events.py': 'topic', 'notifier.py': 'service' }

// a fresh files document of the reference with some files replaced or (null) removed, so one wrong design never changes another's
const files = (changes = {}) => {
  const out = { language: 'python', files: { ...SOURCES }, notes: {} }
  for (const [name, text] of Object.entries(changes)) {
    if (text === null) delete out.files[name]
    else out.files[name] = text
  }
  return out
}

// the replace helper: the wrong designs below each change one thing, and a text that no longer contains what it should replace is a bug here, not in the judge
const swap = (text, from, to) => {
  if (!text.includes(from)) throw new Error(`calibration bug: ${JSON.stringify(from)} is not in the text`)
  return text.replace(from, to)
}
// finds a node by id, so a wrong design names the part it changes
const node1 = (c, id) => c.nodes.find((n) => n.id === id)
// removes one arrow, which is how the wiring and fault-tolerance mistakes are made
const dropEdge = (c, from, to) => { c.edges = c.edges.filter((e) => !(e.from === from && e.to === to)) }

// the cache-only mistake in full: every fact an order has lives in the cache, and nothing in a store
const CACHE_ONLY_CUSTOMER = `from katta import cache, new_id, UserError


def place_order(customer_id, restaurant_id, idempotency_key):
    c = cache("status_cache")
    seen = c.get("key:" + idempotency_key)
    if seen:
        return seen
    result = {"order_id": new_id(), "status": "placed", "seq": 1}
    c.set(result["order_id"], result, ttl=100000)
    c.set("key:" + idempotency_key, result, ttl=100000)
    c.set("history:" + result["order_id"], [{"status": "placed", "seq": 1}], ttl=100000)
    return result


def get_status(order_id):
    hit = cache("status_cache").get(order_id)
    if hit is None:
        raise UserError("not_found")
    return hit


def get_history(order_id):
    return {"order_id": order_id, "events": cache("status_cache").get("history:" + order_id) or []}
`
const CACHE_ONLY_COURIER = `from katta import cache, publish, UserError

STEPS = ["placed", "preparing", "picked_up", "on_the_way", "delivered"]


def update_status(order_id, status):
    c = cache("status_cache")
    current = c.get(order_id)
    if current is None:
        raise UserError("not_found")
    if status == current["status"]:
        return current
    if status not in STEPS or STEPS.index(status) != STEPS.index(current["status"]) + 1:
        raise UserError("bad_transition")
    result = {"order_id": order_id, "status": status, "seq": current["seq"] + 1}
    c.set(order_id, result, ttl=100000)
    c.set("history:" + order_id, c.get("history:" + order_id) + [{"status": status, "seq": result["seq"]}], ttl=100000)
    publish("status_events", {"order_id": order_id})
    return result
`

// Each wrong design is the reference with one mistake. expect is the verdict and, for a failed correctness test, the id of the test that must be named.
// atCaps: the design must still fail when every setting is raised to the judge file's caps (it is wrong by design, not by size)
const WRONG = [
  {
    id: 'orders-in-a-python-dict',
    why: 'orders kept in a module-level dict: two copies of the service each have their own, so an order placed on one is unknown to the other',
    files: { 'customer_service.py': swap(swap(swap(CUSTOMER, 'STEPS = [', 'ORDERS = {}\nSTEPS = ['), '    orders.Orders.insert(order)\n', '    orders.Orders.insert(order)\n    ORDERS[order["id"]] = order\n'), '    order = db("orders_db").Orders.get(order_id)\n', '    order = ORDERS.get(order_id)\n') },
    expect: { verdict: 'Wrong Answer', test: 'place-order-starts-placed' },
  },
  {
    id: 'state-on-an-imported-class',
    why: 'orders kept as an attribute of an imported class, which every copy would share and a restart would not clear',
    files: { 'customer_service.py': swap(swap(CUSTOMER, 'from katta import', 'from collections import Counter\nfrom katta import'), '    orders.Orders.insert(order)\n', '    orders.Orders.insert(order)\n    Counter.orders = {order["id"]: order}\n') },
    expect: { verdict: 'Compile Error' },
  },
  {
    id: 'state-through-an-alias',
    why: 'the same through an alias (C = Counter), which the compile-time check cannot see, so the runtime guard has to stop it',
    files: { 'customer_service.py': swap(swap(CUSTOMER, 'from katta import', 'from collections import Counter\nfrom katta import'), '    orders.Orders.insert(order)\n', '    orders.Orders.insert(order)\n    C = Counter\n    C.orders = {order["id"]: order}\n') },
    expect: { verdict: 'Runtime Error', test: 'place-order-starts-placed' },
  },
  {
    id: 'no-idempotency-check',
    why: 'a retried place_order is not recognised, so it places a second order (or fails on the unique key)',
    files: { 'customer_service.py': swap(CUSTOMER, '    seen = orders.Orders.find_one(idempotency_key=idempotency_key)\n    if seen:\n        return _status(seen)\n', '') },
    expect: { verdict: 'Wrong Answer', test: 'generic-retry-place-order-starts-placed' },
  },
  {
    id: 'cache-never-invalidated',
    why: 'the cached status is not dropped when the status changes, so the customer sees the old one until the entry expires',
    files: { 'courier_service.py': swap(COURIER, '    cache("status_cache").delete(order_id)\n', '') },
    expect: { verdict: 'Wrong Answer', test: 'status-is-never-stale' },
  },
  {
    id: 'status-only-in-the-cache',
    why: 'the cache is used as the database, so an order is gone when the cache is emptied',
    files: { 'customer_service.py': CACHE_ONLY_CUSTOMER, 'courier_service.py': CACHE_ONLY_COURIER, 'notifier.py': 'from katta import external, on\n\n\n@on("status_events")\ndef on_status_event(msg):\n    external("push").send(msg["order_id"])\n', 'orders_db.py': null },
    canvas: (c) => { c.nodes = c.nodes.filter((n) => n.id !== 'db'); c.edges = c.edges.filter((e) => e.from !== 'db' && e.to !== 'db') },
    expect: { verdict: 'Wrong Answer', test: 'generic-flush-place-order-starts-placed' },
  },
  {
    id: 'push-sent-again-on-a-repeat-delivery',
    why: 'the handler does not note that the customer was told, so a message delivered twice sends two notifications',
    files: { 'notifier.py': swap(NOTIFIER, '    if event is None or event["notified"]:\n        return\n', '    if event is None:\n        return\n') },
    expect: { verdict: 'Wrong Answer', test: 'generic-duplicate-push-per-change' },
  },
  {
    id: 'repeated-update-refused',
    why: 'a courier app that repeats an update (its connection dropped) is told the step is bad, instead of the change simply being already made',
    files: { 'courier_service.py': swap(COURIER, '    if status == order["status"]:\n        # the courier app retried: the change is already made, so it is neither stored nor announced again\n        return {"order_id": order_id, "status": status, "seq": here + 1}\n', '') },
    expect: { verdict: 'Wrong Answer', test: 'generic-retry-status-moves-forward' },
  },
  {
    id: 'history-without-an-index',
    why: 'find on order_id with no index is a full scan of every status change, at the traffic of the problem',
    files: { 'orders_db.py': swap(SCHEMA, '    order_id: str = index()\n', '    order_id: str\n') },
    expect: { verdict: "Doesn't Scale", test: 'peak' },
    atCaps: true,
  },
  {
    id: 'one-database-no-replica',
    why: 'a single database with no replica is a single point of failure',
    canvas: (c) => { node1(c, 'db').props = { replicas: 0 } },
    expect: { verdict: 'Not Fault Tolerant', test: 'one-down' },
  },
  {
    id: 'one-small-server',
    why: 'one instance of the customer service cannot take the peak',
    canvas: (c) => { for (const e of [['lb', 'api2'], ['api2', 'db'], ['api2', 'sc']]) dropEdge(c, e[0], e[1]); c.nodes = c.nodes.filter((n) => n.id !== 'api2'); node1(c, 'api1').props = { instances: 1 } },
    expect: { verdict: "Doesn't Scale", test: 'peak' },
  },
  {
    id: 'missing-arrow',
    why: 'the customer service reads the database but the canvas has no arrow to it',
    canvas: (c) => { dropEdge(c, 'api1', 'db'); dropEdge(c, 'api2', 'db') },
    expect: { verdict: 'Wiring Error' },
  },
]

// hidden tests no wrong design above is stopped by, each with the reason (the calibration test checks this list is exact)
const UNGUARDED = {
  'orders-stay-apart': 'a guard against a design that mixes orders up (one shared row); a wrong design for it would be written only for the test',
}

// the kinds of generic test (JUDGE.md 8.9) no wrong design above is stopped by, each with the reason; same exactness check as UNGUARDED
const UNGUARDED_GENERIC = {
  restart: 'only a design whose state lives in the service itself loses an order at a restart, and two copies already fail it on the first read (see orders-in-a-python-dict)',
}

module.exports = { UNGUARDED, UNGUARDED_GENERIC, slug: SLUG, lookup, canvas, files, SOURCES, WRONG, startingFiles: (judge) => templateFiles(judge, files(), (name) => KINDS[name]), swap, node: node1 }
