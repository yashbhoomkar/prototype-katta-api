// Calibration designs for content/judges/order-status-updates.json (JUDGE.md 8.4): a reference design, the starting design and wrong designs
// Why this file exists: a judge file is only trustworthy if a design known to be right is Accepted and each known mistake gets exactly its verdict
// and test, so the judge file's tests and caps are measured against real designs, not guessed. The wrong designs are test code, never served; the reference is the one design that is (content/solutions).
const path = require('path')
const { loadComponents } = require('../../services/componentStore')
const { templateFiles, loadSolution } = require('./kit')

const lookup = loadComponents(path.join(__dirname, '..', '..', '..', 'content', 'components.json')).lookup
const SLUG = 'order-status-updates'

// The reference design (canvas and files) is content, content/solutions/<slug>.json, because readers are shown it once they are signed in
// Why it is read from there and not written here: one source means CI keeps proving that the design readers are served is Accepted, and the wrong designs
// below are made from the very text readers see, so the two can never drift apart
const SOLUTION = loadSolution(SLUG)
const canvas = () => structuredClone(SOLUTION.canvas)
const SOURCES = SOLUTION.files.files

// the customer's side: placing an order and reading it. STEPS is repeated in the courier's file because a service file may only import the SDK and the standard library
const CUSTOMER = SOURCES['customer_service.py']

// the courier's side: moving an order one step forward, which is also what tells the customer
const COURIER = SOURCES['courier_service.py']

const NOTIFIER = SOURCES['notifier.py']

const SCHEMA = SOURCES['orders_db.py']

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
