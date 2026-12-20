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

// builds a part of the canvas, as leaderboard.js does, for the correct designs that change the parts
const node = (id, component, extra = {}) => ({ id, component, pos: [0, 0, 0], ...extra })

// pieces of the reference, cut out of its own text so a wrong design removes exactly one of them
// Why they are sliced and not retyped: if the reference's wording changes, these still match it, or swap() fails loudly here and not quietly in a verdict
const between = (text, from, to) => text.slice(text.indexOf(from), text.indexOf(to))
const ORDER_CHECK = between(CUSTOMER, '    # refused before', '    # a retried request')
const SEEN_BLOCK = between(CUSTOMER, '    seen = ', '    order = {')
const KEY_CHECK = between(CUSTOMER, '        if seen["customer_id"]', '        return _status(seen)')
const HISTORY_CHECK = between(CUSTOMER, '    if not events:', '    return {"order_id": order_id, "events"')
const READ_GUARD = between(CUSTOMER, '    try:\n        hit = statuses.get(order_id)', '    if hit is not None:')
const FILL_GUARD = between(CUSTOMER, '    try:\n        statuses.set(order_id, result)', '    return result\n\n\ndef get_history')
const NOOP_BLOCK = between(COURIER, '    if status == order["status"]:', '    if STEPS.index(status) != here + 1:')
const FORGET_BODY = between(COURIER, '    statuses = cache("status_cache")\n    try:', '\n\ndef update_status')
const STEPS_LINE = 'STEPS = ["placed", "preparing", "picked_up", "on_the_way", "delivered"]'

// the cache-only mistake in full: every fact an order has lives in the cache, and nothing in a store
// (it refuses and answers exactly as the page says, so the visible tests before the cache's own do not stop it first)
const CACHE_ONLY_CUSTOMER = `from katta import cache, new_id, UserError

def place_order(customer_id, restaurant_id, idempotency_key):
    if not customer_id.strip() or not restaurant_id.strip() or not idempotency_key.strip():
        raise UserError("invalid_order")
    c = cache("status_cache")
    seen = c.get("key:" + idempotency_key)
    if seen:
        if seen["customer_id"] != customer_id or seen["restaurant_id"] != restaurant_id:
            raise UserError("key_reused")
        return c.get(seen["order_id"])
    result = {"order_id": new_id(), "status": "placed", "seq": 1}
    c.set(result["order_id"], result, ttl=100000)
    c.set("key:" + idempotency_key, {"order_id": result["order_id"], "customer_id": customer_id, "restaurant_id": restaurant_id}, ttl=100000)
    c.set("history:" + result["order_id"], [{"status": "placed", "seq": 1}], ttl=100000)
    return result

def get_status(order_id):
    hit = cache("status_cache").get(order_id)
    if hit is None:
        raise UserError("not_found")
    return hit

def get_history(order_id):
    events = cache("status_cache").get("history:" + order_id)
    if events is None:
        raise UserError("not_found")
    return {"order_id": order_id, "events": events}
`
const CACHE_ONLY_COURIER = `from katta import cache, publish, UserError

STEPS = ["placed", "preparing", "picked_up", "on_the_way", "delivered"]

def update_status(order_id, status):
    if status not in STEPS:
        raise UserError("invalid_status")
    c = cache("status_cache")
    current = c.get(order_id)
    if current is None:
        raise UserError("not_found")
    if status == current["status"]:
        return current
    if STEPS.index(status) != STEPS.index(current["status"]) + 1:
        raise UserError("bad_transition")
    result = {"order_id": order_id, "status": status, "seq": current["seq"] + 1}
    c.set(order_id, result, ttl=100000)
    c.set("history:" + order_id, c.get("history:" + order_id) + [{"status": status, "seq": result["seq"]}], ttl=100000)
    publish("status_events", {"order_id": order_id})
    return result
`

// ---------- correct designs that differ from the reference (JUDGE.md 8.4)

// (b) no cache at all: 690 status reads a second are a small load for a store with two replicas, so every status is read from the store
// Why it is correct: the page says the cache is a shortcut, never a need; what it forces is that a change shows at once, and a store read always does
const NO_CACHE_CUSTOMER = swap(swap(CUSTOMER, 'from katta import db, cache, new_id, UserError, Unavailable, Timeout', 'from katta import db, new_id, UserError'), between(CUSTOMER, 'def get_status', 'def get_history'), `def get_status(order_id):
    # no cache: one indexed read of the order, which is the status it has now
    order = db("orders_db").Orders.get(order_id)
    if order is None:
        raise UserError("not_found")
    return _status(order)


`)
const NO_CACHE_COURIER = swap(swap(swap(COURIER, 'from katta import db, cache, publish, new_id, UserError, Unavailable, Timeout', 'from katta import db, publish, new_id, UserError'), between(COURIER, 'def _forget', 'def update_status'), ''), '    _forget(order_id, result)\n', '')
// the canvas of (b): the same design without the cache and the arrows to it
const noCacheCanvas = (c) => { c.nodes = c.nodes.filter((n) => n.id !== 'sc'); c.edges = c.edges.filter((e) => e.to !== 'sc') }

// (c) one row for each order, with its history inside it: a change is one write, so the status and its event can never be torn apart; the cache is written
// through (the new status replaces the old) and the customer is told once by a row for each (order, change) that was announced
const ROW_SCHEMA = `from katta import Table, key, unique


class Orders(Table):
    # the whole order is one row: its status and its history, so a change is one write and a status can never be ahead of its event
    id: str = key()
    idempotency_key: str = unique()
    customer_id: str
    restaurant_id: str
    status: str
    history: list


class Told(Table):
    # one row for each change the customer was told of, keyed by order and seq: a message delivered twice finds its row and sends nothing
    id: str = key()
`
const ROW_CUSTOMER = `from katta import db, cache, new_id, UserError, Unavailable, Timeout


def _status(order):
    # one event for every status the order has had, so the seq is the length of the history
    return {"order_id": order["id"], "status": order["status"], "seq": len(order["history"])}


def place_order(customer_id, restaurant_id, idempotency_key):
    # refused before anything is read or written, so a refused order leaves nothing behind
    if not customer_id.strip() or not restaurant_id.strip() or not idempotency_key.strip():
        raise UserError("invalid_order")
    orders = db("orders_db").Orders
    seen = orders.find_one(idempotency_key=idempotency_key)
    if seen:
        if seen["customer_id"] != customer_id or seen["restaurant_id"] != restaurant_id:
            # the same key for another order must never show a customer someone else's order
            raise UserError("key_reused")
        return _status(seen)
    order = {"id": new_id(), "idempotency_key": idempotency_key, "customer_id": customer_id,
             "restaurant_id": restaurant_id, "status": "placed", "history": [{"status": "placed", "seq": 1}]}
    # the order and its first event are one insert
    orders.insert(order)
    return _status(order)


# the cache first, then the order's one row in the store, which holds the status and the history together
def get_status(order_id):
    statuses = cache("status_cache")
    try:
        hit = statuses.get(order_id)
    except (Unavailable, Timeout):
        # a shortcut only: the store has every order
        hit = None
    if hit is not None:
        return hit
    order = db("orders_db").Orders.get(order_id)
    if order is None:
        raise UserError("not_found")
    result = _status(order)
    try:
        statuses.set(order_id, result)
    except (Unavailable, Timeout):
        pass
    return result


def get_history(order_id):
    # the history is in the order's row, so unknown order and unknown history are the same lookup
    order = db("orders_db").Orders.get(order_id)
    if order is None:
        raise UserError("not_found")
    return {"order_id": order_id, "events": [{"status": e["status"], "seq": e["seq"]} for e in order["history"]]}
`
const ROW_COURIER = `from katta import db, cache, publish, UserError, Unavailable, Timeout

STEPS = ["placed", "preparing", "picked_up", "on_the_way", "delivered"]


def _keep(order_id, result):
    # write-through: the new status replaces the old in the cache, so the next read needs no store read
    statuses = cache("status_cache")
    try:
        statuses.set(order_id, result)
    except (Unavailable, Timeout):
        # the old status may still be there and the change must show at once, so the entry is dropped instead; a cache out of reach altogether is left to its own lifetime
        try:
            statuses.delete(order_id)
        except (Unavailable, Timeout):
            pass


# the row is moved only if it still holds the step it was read with, so two couriers never both advance it
def update_status(order_id, status):
    if status not in STEPS:
        raise UserError("invalid_status")
    orders = db("orders_db").Orders
    order = orders.get(order_id)
    if order is None:
        raise UserError("not_found")
    seq = len(order["history"])
    if status == order["status"]:
        # a repeat: already made, so neither stored nor announced again
        return {"order_id": order_id, "status": status, "seq": seq}
    if STEPS.index(status) != seq:
        # the next step is the one at the index of the history's length; any other is skipped, taken back or past delivered
        raise UserError("bad_transition")
    result = {"order_id": order_id, "status": status, "seq": seq + 1}
    # the status and its event in one write, guarded by the status the row had when it was read: two racing updates cannot both win
    if not orders.update_if(order_id, expect={"status": order["status"]}, status=status, history=list(order["history"]) + [{"status": status, "seq": seq + 1}]):
        return update_status(order_id, status)
    _keep(order_id, result)
    publish("status_events", {"order_id": order_id, "seq": seq + 1})
    return result
`
const ROW_NOTIFIER = `from katta import db, external, on


@on("status_events")
def on_status_event(msg):
    # a message can arrive twice (the topic is at-least-once), so each change the customer was told of has a row, found before the push is sent
    told = db("orders_db").Told
    row_id = msg["order_id"] + ":" + str(msg["seq"])
    if told.get(row_id) is not None:
        return
    external("push").send(msg["order_id"])
    told.insert({"id": row_id})
`

// (d) one kind of server for all four endpoints, written as folders with a helper file and served as routes with the contract's statuses
const SHOP_STEPS = `STEPS = ["placed", "preparing", "picked_up", "on_the_way", "delivered"]


def status_of(order):
    # the one place that turns a stored order into the page's answer, so no route can answer in another shape
    return {"order_id": order["id"], "status": order["status"], "seq": STEPS.index(order["status"]) + 1}


def is_next(current, wanted):
    # the page's one rule of movement, kept in one place: only the status after the current one is a step
    return STEPS.index(wanted) == STEPS.index(current) + 1
`
const SHOP_ROUTES = `from katta import db, cache, publish, app, HTTPException, new_id, Unavailable, Timeout
from .steps import STEPS, status_of, is_next


@app.post("/orders")
def place(customer_id, restaurant_id, idempotency_key):
    # 400 as the contract lists, before anything is read or written
    if not customer_id.strip() or not restaurant_id.strip() or not idempotency_key.strip():
        raise HTTPException(400, "invalid_order")
    orders = db("orders_db")
    seen = orders.Orders.find_one(idempotency_key=idempotency_key)
    if seen:
        if seen["customer_id"] != customer_id or seen["restaurant_id"] != restaurant_id:
            raise HTTPException(409, "key_reused")
        return status_of(seen)
    order = {"id": new_id(), "customer_id": customer_id, "restaurant_id": restaurant_id,
             "status": "placed", "idempotency_key": idempotency_key}
    orders.Orders.insert(order)
    orders.StatusEvents.insert({"id": new_id(), "order_id": order["id"], "status": "placed", "seq": 1, "notified": True})
    return status_of(order)


# routes in one server: the customer's read goes through the same cache-or-store rule as the two-server design
@app.get("/orders/{order_id}/status")
def current(order_id):
    statuses = cache("status_cache")
    try:
        hit = statuses.get(order_id)
    except (Unavailable, Timeout):
        # the cache is a shortcut: when it does not answer, the order is read from the store as a miss
        hit = None
    if hit is not None:
        return hit
    order = db("orders_db").Orders.get(order_id)
    if order is None:
        raise HTTPException(404, "not_found")
    result = status_of(order)
    try:
        statuses.set(order_id, result)
    except (Unavailable, Timeout):
        pass
    return result


# the history is in the store only, so it is read there and never from the cache
@app.get("/orders/{order_id}/history")
def history(order_id):
    events = db("orders_db").StatusEvents.find(order_id=order_id)
    if not events:
        raise HTTPException(404, "not_found")
    return {"order_id": order_id, "events": [{"status": e["status"], "seq": e["seq"]} for e in sorted(events, key=lambda e: e["seq"])]}


# a courier's update, checked against the next step before anything is written
@app.put("/orders/{order_id}/status")
def move(order_id, status):
    if status not in STEPS:
        raise HTTPException(400, "invalid_status")
    orders = db("orders_db")
    order = orders.Orders.get(order_id)
    if order is None:
        raise HTTPException(404, "not_found")
    if status == order["status"]:
        # a repeat: already made, so neither stored nor announced again
        return status_of(order)
    if not is_next(order["status"], status):
        raise HTTPException(409, "bad_transition")
    seq = STEPS.index(status) + 1
    event = {"id": new_id(), "order_id": order_id, "status": status, "seq": seq, "notified": False}
    if not orders.Orders.update_if(order_id, expect={"status": order["status"]}, status=status):
        # lost the race to another update: look again
        return move(order_id, status)
    orders.StatusEvents.insert(event)
    # the old status is dropped, and dropped again once if the cache did not answer: a change must show at once
    for _ in range(2):
        try:
            cache("status_cache").delete(order_id)
            break
        except (Unavailable, Timeout):
            continue
    publish("status_events", {"event_id": event["id"]})
    return {"order_id": order_id, "status": status, "seq": seq}
`
// the canvas of (d): the same load balancer, zones, store, cache, topic and notifiers, with one kind of server for all four endpoints in each zone
const shopCanvas = (c) => {
  const gone = new Set(['api1', 'api2', 'cs1', 'cs2'])
  c.nodes = c.nodes.filter((n) => !gone.has(n.id))
  c.edges = c.edges.filter((e) => !gone.has(e.from) && !gone.has(e.to))
  node1(c, 'db').file = 'orders_db/tables.py'
  node1(c, 'sc').file = 'status_cache/cache.py'
  c.nodes.push(node('shop1', 'server', { pos: [20, 0, 4], parent: 'za', props: { instances: 5 }, file: 'shop_server/routes.py' }), node('shop2', 'server', { pos: [20, 0, 20], parent: 'zb', props: { instances: 5 }, file: 'shop_server/routes.py' }))
  for (const s of ['shop1', 'shop2']) c.edges.push({ from: 'lb', to: s }, { from: s, to: 'db' }, { from: s, to: 'sc' }, { from: s, to: 'q' })
}

// Designs that must be Accepted with every test passed, and with no hint but the ones an entry names (the judge never forces one answer).
// Each file list is the change from the reference: files given are replaced or added, null removes one. The correct-designs test runs each one the way it runs the reference.
const CORRECT = [
  {
    id: 'reference',
    why: 'the reference: one row for each order and one for each status change, a status cached and dropped by a change, a customer service apart from the courier service, and a cache that is only a shortcut',
    files: {},
  },
  {
    id: 'no-cache',
    why: 'no cache at all: every status is read from the store, which always shows a change at once; the page says the cache is a shortcut and 690 reads a second are small for a store with replicas',
    files: { 'customer_service.py': NO_CACHE_CUSTOMER, 'courier_service.py': NO_CACHE_COURIER, 'status_cache.py': null },
    canvas: noCacheCanvas,
  },
  {
    id: 'one-row-with-its-history',
    why: 'one row for each order with its history inside it (a change is one write), a cache that is written through and not dropped, and a table of the changes the customer was told of; the rules are the reference\'s',
    files: { 'customer_service.py': ROW_CUSTOMER, 'courier_service.py': ROW_COURIER, 'orders_db.py': ROW_SCHEMA, 'notifier.py': ROW_NOTIFIER },
  },
  {
    id: 'one-server-in-folders',
    why: 'one kind of server for all four endpoints, written as folders with a helper file and served as routes with the contract\'s statuses; the store, the cache and the notifier are the reference\'s',
    files: { 'customer_service.py': null, 'courier_service.py': null, 'orders_db.py': null, 'status_cache.py': null, 'shop_server/routes.py': SHOP_ROUTES, 'shop_server/steps.py': SHOP_STEPS, 'orders_db/tables.py': SOURCES['orders_db.py'], 'status_cache/cache.py': SOURCES['status_cache.py'] },
    canvas: shopCanvas,
    // advice, not a verdict: the judge notes that one server carries both a hot read and a rare write, which is the design's own choice
    hints: ['split_candidate'],
  },
]

// ---------- wrong designs added with the endpoints

// the update that answers a step that is not the next with the wrong status (400, not the 409 the contract lists): written as a route, so its status is its own to choose
const WRONG_STATUS_SHOP = swap(SHOP_ROUTES, 'raise HTTPException(409, "bad_transition")', '# 400 is "a bad request"; the contract says 409, "not allowed in the order\'s state", and a client may treat the two differently\n        raise HTTPException(400, "bad_transition")')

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
    files: { 'customer_service.py': swap(CUSTOMER, SEEN_BLOCK, '') },
    expect: { verdict: 'Runtime Error', test: 'a-key-belongs-to-one-order' },
  },
  {
    id: 'cache-never-invalidated',
    why: 'the cached status is not dropped when the status changes, so the customer sees the old one until the entry expires',
    files: { 'courier_service.py': swap(COURIER, '    _forget(order_id, result)\n', '') },
    expect: { verdict: 'Wrong Answer', test: 'status-is-never-stale' },
  },
  {
    id: 'status-only-in-the-cache',
    why: 'the cache is used as the database, so an order is gone when the cache is emptied',
    files: { 'customer_service.py': CACHE_ONLY_CUSTOMER, 'courier_service.py': CACHE_ONLY_COURIER, 'notifier.py': 'from katta import external, on\n\n\n@on("status_events")\ndef on_status_event(msg):\n    external("push").send(msg["order_id"])\n', 'orders_db.py': null },
    canvas: (c) => { c.nodes = c.nodes.filter((n) => n.id !== 'db'); c.edges = c.edges.filter((e) => e.from !== 'db' && e.to !== 'db') },
    // with no database to fall back on, an order is lost as soon as the cache does not answer: the visible cache-timeout test stops it before any test of an emptied cache runs
    expect: { verdict: 'Runtime Error', test: 'get-status-while-the-cache-times-out' },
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
    files: { 'courier_service.py': swap(COURIER, NOOP_BLOCK, '') },
    expect: { verdict: 'Wrong Answer', test: 'a-repeated-update-changes-nothing' },
  },
  {
    id: 'repeated-update-announced-again',
    why: 'a repeated update is answered as made but stored and announced once more, so the history has the step twice and the customer is told twice',
    files: { 'courier_service.py': swap(COURIER, NOOP_BLOCK, '    if status == order["status"]:\n        again = {"id": new_id(), "order_id": order_id, "status": status, "seq": here + 1, "notified": False}\n        orders.StatusEvents.insert(again)\n        publish("status_events", {"event_id": again["id"]})\n        return {"order_id": order_id, "status": status, "seq": here + 1}\n') },
    expect: { verdict: 'Wrong Answer', test: 'a-repeated-update-changes-nothing' },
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
  // ---- added with the endpoints
  {
    id: 'blank-order-accepted',
    why: 'the order is never checked, so a blank customer, restaurant or key makes an order',
    files: { 'customer_service.py': swap(CUSTOMER, ORDER_CHECK, '') },
    expect: { verdict: 'Wrong Answer', test: 'a-blank-order-is-refused' },
  },
  {
    id: 'refused-order-checked-after-the-write',
    why: 'the check comes after the write, so a refused order has already stored its key, and the correct request that follows with the same key is told the key belongs to another order',
    files: { 'customer_service.py': swap(swap(CUSTOMER, ORDER_CHECK, ''), '    return _status(order)\n\n\ndef get_status', `${ORDER_CHECK}    return _status(order)\n\n\ndef get_status`) },
    expect: { verdict: 'Wrong Answer', test: 'a-refused-order-changes-nothing' },
  },
  {
    id: 'key-reuse-ignored',
    why: 'a key that belongs to another customer\'s order answers that order, so one customer is shown someone else\'s order',
    files: { 'customer_service.py': swap(CUSTOMER, KEY_CHECK, '') },
    expect: { verdict: 'Wrong Answer', test: 'a-key-belongs-to-one-order' },
  },
  {
    id: 'unknown-order-history-is-empty',
    why: 'the history of an order that does not exist is an empty list, where the page says not_found, so a mistyped id looks like an order with nothing in it',
    files: { 'customer_service.py': swap(CUSTOMER, HISTORY_CHECK, '') },
    expect: { verdict: 'Wrong Answer', test: 'an-unknown-order-is-not-found' },
  },
  {
    id: 'unknown-status-is-a-bad-transition',
    why: 'a status that is none of the five is answered as bad_transition (409), so the courier app cannot tell a typo from a step that is not the next',
    files: { 'courier_service.py': swap(COURIER, 'raise UserError("invalid_status")', 'raise UserError("bad_transition")') },
    expect: { verdict: 'Wrong Answer', test: 'an-unknown-status-is-refused' },
  },
  {
    id: 'bad-update-stored-before-it-is-refused',
    why: 'the order takes the new status first and is refused afterwards, so a skipped step is already in the store when the courier app is told it is not allowed',
    files: { 'courier_service.py': swap(COURIER, '        raise UserError("bad_transition")', '        orders.Orders.update(order_id, status=status)\n        raise UserError("bad_transition")') },
    expect: { verdict: 'Wrong Answer', test: 'steps-cannot-be-skipped' },
  },
  {
    id: 'one-step-back-allowed',
    why: 'the check is a distance of one step either way, so an order can be taken back one status',
    files: { 'courier_service.py': swap(COURIER, '    if STEPS.index(status) != here + 1:', '    if abs(STEPS.index(status) - here) != 1:') },
    expect: { verdict: 'Wrong Answer', test: 'a-step-back-is-refused' },
  },
  {
    id: 'on-the-way-missing',
    why: 'the list of steps has four statuses, so an order cannot be on the way: the courier app is told the status is not one of the five',
    files: { 'customer_service.py': swap(CUSTOMER, STEPS_LINE, 'STEPS = ["placed", "preparing", "picked_up", "delivered"]'), 'courier_service.py': swap(COURIER, STEPS_LINE, 'STEPS = ["placed", "preparing", "picked_up", "delivered"]') },
    expect: { verdict: 'Wrong Answer', test: 'the-whole-journey' },
  },
  {
    id: 'bad-transition-answered-with-400',
    why: 'the step is refused with the code the page lists but the status 400, not the 409 it lists, so a client cannot tell a step that is not the next from a malformed request',
    files: { 'customer_service.py': null, 'courier_service.py': null, 'orders_db.py': null, 'status_cache.py': null, 'shop_server/routes.py': WRONG_STATUS_SHOP, 'shop_server/steps.py': SHOP_STEPS, 'orders_db/tables.py': SOURCES['orders_db.py'], 'status_cache/cache.py': SOURCES['status_cache.py'] },
    canvas: shopCanvas,
    expect: { verdict: 'Wrong Answer', test: 'steps-cannot-be-skipped' },
  },
  {
    id: 'no-fallback-when-the-cache-is-down',
    why: 'the status read treats the cache as always there: when it does not answer, the read ends in an error although every order is in the database',
    files: { 'customer_service.py': swap(swap(swap(CUSTOMER, READ_GUARD, '    hit = statuses.get(order_id)\n'), FILL_GUARD, '    statuses.set(order_id, result)\n'), ', Unavailable, Timeout', '') },
    expect: { verdict: 'Runtime Error', test: 'get-status-while-the-cache-times-out', message: 'while status_cache timed out on cache.get, GET /orders/' },
  },
  {
    id: 'cache-fill-failure-not-caught',
    why: 'the read survives a failed cache read but not the failed write that keeps the status for the next read, so a cache that is down for a few calls fails the read after all',
    files: { 'customer_service.py': swap(CUSTOMER, FILL_GUARD, '    statuses.set(order_id, result)\n') },
    expect: { verdict: 'Wrong Answer', test: 'get-status-while-the-cache-is-down' },
  },
  {
    id: 'clearing-failure-not-caught',
    why: 'the update drops the cached status and does not expect that to fail: with the cache down the change is stored but the update answers an error, and the courier app sends it again',
    files: { 'courier_service.py': swap(COURIER, FORGET_BODY, '    cache("status_cache").delete(order_id)\n') },
    expect: { verdict: 'Wrong Answer', test: 'a-change-shows-at-once-when-the-cache-fails' },
  },
  {
    id: 'clearing-failure-leaves-the-old-status',
    why: 'the update catches the cache\'s failure and goes on, so the old status stays in the cache and the customer sees it until the entry expires, though the page says a change shows at once',
    files: { 'courier_service.py': swap(COURIER, FORGET_BODY, '    try:\n        cache("status_cache").delete(order_id)\n    except (Unavailable, Timeout):\n        pass\n') },
    expect: { verdict: 'Wrong Answer', test: 'a-change-shows-at-once-when-the-cache-fails' },
  },
]

// hidden tests no wrong design above is stopped by, each with the reason (the calibration test checks this list is exact)
const UNGUARDED = {
  'orders-stay-apart': 'a guard against a design that mixes orders up (one shared row); a wrong design for it would be written only for the test',
  'place-order-retry-after-a-database-error': 'placing an order is one find and then inserts, and the fault fails one call and then lets the retry through, so there is no step between two calls for a design to be torn at; a design that swallows the error and answers as if it had stored the order is not seen by a test that is allowed to see an error or a success (orOk), and the retry then stores it',
}

// the kinds of generic test (JUDGE.md 8.9) no wrong design above is stopped by, each with the reason; same exactness check as UNGUARDED
const UNGUARDED_GENERIC = {
  restart: 'only a design whose state lives in the service itself loses an order at a restart, and two copies already fail it on the first read (see orders-in-a-python-dict)',
  cacheFlush: 'only a design that keeps the orders in the cache loses them when it is emptied, and the one wrong design that does (status-only-in-the-cache) has no store, so the visible cache-timeout test stops it before any hidden or generic test runs',
  retry: 'a repeated place_order and a repeated update_status are already tested by hand (a-key-belongs-to-one-order and a-repeated-update-changes-nothing), and those run before the derived ones, so a design that makes a second order or refuses a repeat fails them first',
}

module.exports = { CORRECT, UNGUARDED, UNGUARDED_GENERIC, slug: SLUG, lookup, canvas, files, SOURCES, WRONG, startingFiles: (judge) => templateFiles(judge, files(), (name) => KINDS[name]), swap, node: node1 }
