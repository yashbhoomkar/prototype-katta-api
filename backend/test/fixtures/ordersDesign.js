// test fixture: a small, correct design for fixtures/order-status-updates.json (a canvas, its files and the lookup that says what each part is)
// Why this file exists: the judge's tests need one design that is Accepted, so each test can break exactly one thing in it and see the one verdict that thing should give
const path = require('path')
const { loadComponents } = require('../../services/componentStore')

const componentStore = loadComponents(path.join(__dirname, '..', '..', '..', 'content', 'components.json'))
const lookup = componentStore.lookup
const judge = require('./order-status-updates.json')

// one node helper so a test reads as the design it describes
const node = (id, component, extra = {}) => ({ id, component, pos: [0, 0, 0], ...extra })

// The design is sized for the fixture judge file (peakRps 400): two zones, each with a server of the order service and one of the notifier, a database
// with a replica and a cache with two nodes outside the zones, so every part on a request path survives losing one unit or one zone (JUDGE.md 5.5)
const canvas = () => ({
  v: 1,
  nodes: [
    node('app', 'client', { app: 'customer_app' }),
    node('lb', 'load-balancer'),
    node('api1', 'server', { file: 'order_service.py', parent: 'za' }),
    node('api2', 'server', { file: 'order_service.py', parent: 'zb' }),
    node('db', 'sql-database', { file: 'orders_db.py', props: { replicas: 1 } }),
    node('mc', 'cache', { file: 'menu_cache.py', props: { nodes: 2 } }),
    node('q', 'queue', { file: 'order_events.py' }),
    node('notif', 'server', { file: 'notifier.py', parent: 'za' }),
    node('notif2', 'server', { file: 'notifier.py', parent: 'zb' }),
    node('sch', 'scheduler', { file: 'expire_unpaid.py' }),
    node('pay', 'external-service', { label: 'Payments' }),
    node('push', 'external-service', { label: 'Push' }),
  ],
  groups: [
    { id: 'za', kind: 'zone', label: 'Zone A', pos: [0, 0, 0], size: [1, 1] },
    { id: 'zb', kind: 'zone', label: 'Zone B', pos: [0, 0, 0], size: [1, 1] },
  ],
  edges: [
    ['app', 'lb'], ['lb', 'api1'], ['lb', 'api2'], ['api1', 'db'], ['api2', 'db'], ['api1', 'mc'], ['api2', 'mc'], ['api1', 'q'], ['api2', 'q'],
    ['api1', 'pay'], ['api2', 'pay'], ['q', 'notif'], ['q', 'notif2'], ['notif', 'push'], ['notif2', 'push'], ['notif', 'db'], ['notif2', 'db'], ['sch', 'notif'], ['sch', 'notif2'],
  ].map(([from, to]) => ({ from, to })),
})

const SOURCES = {
  'order_service.py': `from katta import db, cache, publish, external, new_id, UserError

CATALOGUE = {"r1": [{"item_id": "b", "name": "Burger", "price": 12.5}]}


def get_menu(restaurant_id):
    menus = cache("menu_cache")
    hit = menus.get(restaurant_id)
    if hit is not None:
        return hit
    items = CATALOGUE.get(restaurant_id)
    if items is None:
        raise UserError("unknown_restaurant")
    menu = {"restaurant_id": restaurant_id, "items": items}
    menus.set(restaurant_id, menu)
    return menu


def place_order(customer_id, restaurant_id, items, idempotency_key):
    orders = db("orders_db").Orders
    seen = orders.find_one(idempotency_key=idempotency_key)
    if seen:
        return seen
    total = sum(i.price * i.qty for i in items)
    payment = external("payments").charge(customer_id, total, idempotency_key)
    if not payment.ok:
        raise UserError("payment_failed")
    order = {"id": new_id(), "customer_id": customer_id, "restaurant_id": restaurant_id, "status": "paid", "total": float(total), "idempotency_key": idempotency_key}
    orders.insert(order)
    publish("order_events", {"type": "order_placed", "order_id": order["id"]})
    return order


def get_order(order_id):
    row = db("orders_db").Orders.get(order_id)
    if row is None:
        raise UserError("not_found")
    return row
`,
  'orders_db.py': `from katta import Table, key, index, unique


class Orders(Table):
    id: str = key()
    customer_id: str = index()
    idempotency_key: str = unique()
    restaurant_id: str
    status: str = index()
    total: float
`,
  'menu_cache.py': `from katta import Cache

cache = Cache(ttl_seconds=300, eviction="lru", max_items=100_000)
`,
  'order_events.py': `from katta import Topic

topic = Topic(delivery="at_least_once")
`,
  'notifier.py': `from katta import db, external, on


@on("order_events")
def on_order_event(msg):
    if msg["type"] == "order_placed":
        external("push").send(msg["order_id"])


def expire_unpaid_orders():
    return len(db("orders_db").Orders.find(status="unpaid"))
`,
  'expire_unpaid.py': `from katta import Every

schedule = Every(minutes=5, call=("notifier", "expire_unpaid_orders"))
`,
}

// a fresh copy of the files document, so a test can change it without touching another's
const files = (changes = {}) => {
  const out = { language: 'python', files: { ...SOURCES }, notes: {} }
  for (const [name, text] of Object.entries(changes)) {
    if (text === null) delete out.files[name]
    else out.files[name] = text
  }
  return out
}

// the full judge file and a public view of it (what GET /problems/:slug/judge serves): the hidden tests are only { id, title }
const fullJudge = () => structuredClone(judge)

module.exports = { lookup, judge: fullJudge, canvas, files, SOURCES, node }
