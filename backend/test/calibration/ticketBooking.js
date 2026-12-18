// Calibration designs for content/judges/ticket-booking.json (JUDGE.md 8.4): a reference design, the starting design and wrong designs
// Why this file exists: same as orderStatus.js; the judge file's tests and caps are measured against real designs, so a known-right design is Accepted and
// each known mistake gets exactly its verdict and test. It is test code: nothing here is served to readers.
const path = require('path')
const { loadComponents } = require('../../services/componentStore')
const { templateFiles } = require('./kit')

const lookup = loadComponents(path.join(__dirname, '..', '..', '..', 'content', 'components.json')).lookup
const SLUG = 'ticket-booking'

const node = (id, component, extra = {}) => ({ id, component, pos: [0, 0, 0], ...extra })

// The reference canvas: two zones, each with servers for the seat map (reads) and for bookings (writes), one SQL database (two shards so the rush's 1,200 bookings
// a second fit, one replica that serves the map's misses) and one two-node cache of seat maps outside the zones, so every part on a request path survives losing
// one unit or one whole zone (JUDGE.md 5.5). Map reads are 7 x the bookings, so the two are separate services that grow separately.
const canvas = () => ({
  v: 1,
  nodes: [
    node('viewer', 'client', { app: 'map_app' }),
    node('buyer', 'client', { app: 'buy_app' }),
    node('lb', 'load-balancer'),
    node('m1', 'server', { file: 'map_service.py', parent: 'za', props: { instances: 12 } }),
    node('m2', 'server', { file: 'map_service.py', parent: 'zb', props: { instances: 12 } }),
    node('b1', 'server', { file: 'booking_service.py', parent: 'za', props: { instances: 4 } }),
    node('b2', 'server', { file: 'booking_service.py', parent: 'zb', props: { instances: 4 } }),
    node('db', 'sql-database', { file: 'seats_db.py', props: { shards: 2, replicas: 1 } }),
    node('mc', 'cache', { file: 'map_cache.py', props: { nodes: 2 } }),
  ],
  groups: [
    { id: 'za', kind: 'zone', label: 'Zone A', pos: [0, 0, 0], size: [1, 1] },
    { id: 'zb', kind: 'zone', label: 'Zone B', pos: [0, 0, 0], size: [1, 1] },
  ],
  edges: [
    ['viewer', 'lb'], ['buyer', 'lb'], ['lb', 'm1'], ['lb', 'm2'], ['lb', 'b1'], ['lb', 'b2'],
    ['m1', 'mc'], ['m2', 'mc'], ['m1', 'db'], ['m2', 'db'], ['b1', 'db'], ['b2', 'db'],
  ].map(([from, to]) => ({ from, to })),
})

// the map side: the hot path. One cache lookup; on a miss the sold seats of the show are read by the index and the map is cached for the cache's 2 seconds
const MAP_SERVICE = `from katta import db, cache


def get_seats(show_id):
    maps = cache("map_cache")
    seat_map = maps.get(show_id)
    if seat_map is None:
        # a miss: the one store read of a map, by index(show_id); a show nobody has booked gets an empty map, which is cached like any other
        rows = db("seats_db").Seats.find(show_id=show_id)
        # sold seats in seat order, so the same sales always give the same map
        seat_map = {"show_id": show_id, "booked": sorted(r["seat_id"] for r in rows)}
        # no clearing on a booking: the map may be 2 seconds old, and the booking itself is checked at the database, so a stale map cannot sell a seat twice
        maps.set(show_id, seat_map)
    return seat_map
`

// the booking side: the database decides who gets a seat, never the cache. insert is refused for a key that exists, which is the check-and-write in one step
const BOOKING_SERVICE = `from katta import db, new_id, UserError, DuplicateKeyError


def book_seat(show_id, seat_id, fan_id):
    seats = db("seats_db").Seats
    booking = {"seat_id": seat_id, "show_id": show_id, "status": "booked", "booking_id": new_id(), "fan_id": fan_id}
    try:
        # the seat is the table's key, so the primary refuses a second booking of it however stale the fan's seat map was
        seats.insert(booking)
    except DuplicateKeyError:
        held = seats.get(seat_id)
        if held["fan_id"] == fan_id:
            # the same fan retrying (a lost answer): the booking they already hold, not "taken"
            return {"booking_id": held["booking_id"], "show_id": held["show_id"], "seat_id": seat_id, "fan_id": fan_id}
        raise UserError("seat_taken")
    return {"booking_id": booking["booking_id"], "show_id": show_id, "seat_id": seat_id, "fan_id": fan_id}


def get_booking(booking_id):
    row = db("seats_db").Seats.find_one(booking_id=booking_id)
    if row is None:
        raise UserError("not_found")
    return {"booking_id": row["booking_id"], "show_id": row["show_id"], "seat_id": row["seat_id"], "fan_id": row["fan_id"]}
`

const SCHEMA = `from katta import Table, key, index, unique


class Seats(Table):
    # the seat is the key: a seat can be sold once, and the database is what says so
    seat_id: str = key()
    # the seat map is read by show, so the show is indexed: without it every map that misses reads every sold seat
    show_id: str = index()
    # a booking id is never repeated, and a ticket is looked up by it
    booking_id: str = unique()
    fan_id: str
    status: str
`

const SOURCES = {
  'map_service.py': MAP_SERVICE,
  'booking_service.py': BOOKING_SERVICE,
  'seats_db.py': SCHEMA,
  // 5,000 shows is every seat map there is; 2 seconds is the page's freshness, and the full hit ratio is earned from 2 s up
  'map_cache.py': 'from katta import Cache\n\n# 5,000 shows, so 5,000 maps; 2 seconds is the most a map may be out of date\ncache = Cache(ttl_seconds=2, eviction="lru", max_items=5_000)\n',
}

// which template each file starts as (its part decides, JUDGE.md 3)
const KINDS = { 'map_service.py': 'service', 'booking_service.py': 'service', 'seats_db.py': 'schema', 'map_cache.py': 'cache' }

// a fresh files document of the reference with some files replaced or (null) removed, so one wrong design never changes another's
const files = (changes = {}) => {
  const out = { language: 'python', files: { ...SOURCES }, notes: {} }
  for (const [name, text] of Object.entries(changes)) {
    if (text === null) delete out.files[name]
    else out.files[name] = text
  }
  return out
}

// a text that no longer contains what it should replace is a bug here, not in the judge
const swap = (text, from, to) => {
  if (!text.includes(from)) throw new Error(`calibration bug: ${JSON.stringify(from)} is not in the text`)
  return text.replace(from, to)
}
// finds a node by id, so a wrong design names the part it changes
const node1 = (c, id) => c.nodes.find((n) => n.id === id)
// removes one arrow, which is how the wiring mistakes are made
const dropEdge = (c, from, to) => { c.edges = c.edges.filter((e) => !(e.from === from && e.to === to)) }
// the cache's file with one setting changed, so a wrong cache differs from the reference in that line only
const cacheWith = (from, to) => swap(SOURCES['map_cache.py'], from, to)

// the no-cache mistake: every map is built from the store; the arrows to the cache go with it so the design has no dangling part
const noCache = (c) => { c.nodes = c.nodes.filter((n) => n.id !== 'mc'); c.edges = c.edges.filter((e) => e.to !== 'mc') }
const NO_CACHE_MAP = `from katta import db


def get_seats(show_id):
    rows = db("seats_db").Seats.find(show_id=show_id)
    return {"show_id": show_id, "booked": sorted(r["seat_id"] for r in rows)}
`

// the cache-as-the-database mistake: the sold seats and the bookings live only in the cache, so an emptied cache forgets every sale and sells the seat again
const CACHE_ONLY_MAP = `from katta import cache


def get_seats(show_id):
    return {"show_id": show_id, "booked": sorted(cache("map_cache").get("show:" + show_id) or [])}
`
const CACHE_ONLY_BOOKING = `from katta import cache, new_id, UserError

FOR_EVER = 10_000_000  # seconds: long enough that nothing expires inside a test


def book_seat(show_id, seat_id, fan_id):
    store = cache("map_cache")
    held = store.get("seat:" + seat_id)
    if held is not None:
        if held["fan_id"] == fan_id:
            return held
        raise UserError("seat_taken")
    booking = {"booking_id": new_id(), "show_id": show_id, "seat_id": seat_id, "fan_id": fan_id}
    store.set("seat:" + seat_id, booking, ttl=FOR_EVER)
    store.set("booking:" + booking["booking_id"], booking, ttl=FOR_EVER)
    store.set("show:" + show_id, (store.get("show:" + show_id) or []) + [seat_id], ttl=FOR_EVER)
    return booking


def get_booking(booking_id):
    booking = cache("map_cache").get("booking:" + booking_id)
    if booking is None:
        raise UserError("not_found")
    return booking
`
const cacheOnlyCanvas = (c) => {
  c.nodes = c.nodes.filter((n) => n.id !== 'db'); c.edges = c.edges.filter((e) => e.from !== 'db' && e.to !== 'db')
  c.edges.push({ from: 'b1', to: 'mc' }, { from: 'b2', to: 'mc' })
}

// the Python-variable mistake: the sales are a dict inside the service, which runs as two copies, and each copy has its own
const MEMORY_SERVICE = `from katta import new_id, UserError

SEATS = {}


def get_seats(show_id):
    return {"show_id": show_id, "booked": sorted(s for s, b in SEATS.items() if b["show_id"] == show_id)}


def book_seat(show_id, seat_id, fan_id):
    held = SEATS.get(seat_id)
    if held is not None:
        if held["fan_id"] == fan_id:
            return held
        raise UserError("seat_taken")
    SEATS[seat_id] = {"booking_id": new_id(), "show_id": show_id, "seat_id": seat_id, "fan_id": fan_id}
    return SEATS[seat_id]


def get_booking(booking_id):
    for b in SEATS.values():
        if b["booking_id"] == booking_id:
            return b
    raise UserError("not_found")
`
// the canvas of that design: one service takes every call, and the store and the cache nobody uses are gone
const memoryCanvas = (c) => {
  const gone = new Set(['b1', 'b2', 'db', 'mc'])
  c.nodes = c.nodes.filter((n) => !gone.has(n.id))
  c.edges = c.edges.filter((e) => !gone.has(e.from) && !gone.has(e.to))
}

// the stale-map mistake: the booking trusts the seat map in the cache, and writes the seat whether or not the database already holds it
const STALE_BOOKING = `from katta import db, cache, new_id, UserError


def book_seat(show_id, seat_id, fan_id):
    seats = db("seats_db").Seats
    # the cached map is a guide, and this design uses it as the answer: a seat the map still shows as free is sold, whatever the database holds
    seat_map = cache("map_cache").get(show_id)
    if seat_map is None:
        seat_map = {"booked": [r["seat_id"] for r in seats.find(show_id=show_id)]}
    if seat_id in seat_map["booked"]:
        raise UserError("seat_taken")
    booking = {"seat_id": seat_id, "show_id": show_id, "status": "booked", "booking_id": new_id(), "fan_id": fan_id}
    if seats.get(seat_id) is None:
        seats.insert(booking)
    else:
        seats.update(seat_id, booking_id=booking["booking_id"], fan_id=fan_id)
    return {"booking_id": booking["booking_id"], "show_id": show_id, "seat_id": seat_id, "fan_id": fan_id}
` + BOOKING_SERVICE.slice(BOOKING_SERVICE.indexOf('\n\ndef get_booking'))
const staleCanvas = (c) => { c.edges.push({ from: 'b1', to: 'mc' }, { from: 'b2', to: 'mc' }) }

// the last-booking-wins mistake: no check at all, so the second fan's booking replaces the first and one seat is sold twice
const LAST_WINS_BOOKING = `from katta import db, new_id


def book_seat(show_id, seat_id, fan_id):
    seats = db("seats_db").Seats
    booking = {"seat_id": seat_id, "show_id": show_id, "status": "booked", "booking_id": new_id(), "fan_id": fan_id}
    if seats.get(seat_id) is None:
        seats.insert(booking)
    else:
        seats.update(seat_id, booking_id=booking["booking_id"], fan_id=fan_id)
    return {"booking_id": booking["booking_id"], "show_id": show_id, "seat_id": seat_id, "fan_id": fan_id}
` + BOOKING_SERVICE.slice(BOOKING_SERVICE.indexOf('\n\ndef get_booking'))

// the retry-is-refused mistake: a fan whose answer was lost asks again and is told the seat is taken, though it is theirs
const RETRY_REFUSED_BOOKING = swap(BOOKING_SERVICE, `        if held["fan_id"] == fan_id:
            # the same fan retrying (a lost answer): the booking they already hold, not "taken"
            return {"booking_id": held["booking_id"], "show_id": held["show_id"], "seat_id": seat_id, "fan_id": fan_id}
`, '')

// the write-then-check mistake: the seat is handed to the new fan first and the refusal comes after, so the fan who was refused has taken the first fan's booking
const WRITE_THEN_CHECK_BOOKING = swap(BOOKING_SERVICE, `        raise UserError("seat_taken")
    return {"booking_id": booking`, `        seats.update(seat_id, fan_id=fan_id)
        raise UserError("seat_taken")
    return {"booking_id": booking`)

// the booking-ids mistakes: the ids are made in the service (a counter kept in a variable, which each of the two copies counts alone, or a draw from a few values),
// and the booking_id field is only indexed, so a repeat is stored without a word
const SCHEMA_ID_NOT_UNIQUE = swap(SCHEMA, 'booking_id: str = unique()', 'booking_id: str = index()')
const COUNTER_BOOKING = swap(swap(BOOKING_SERVICE, '"booking_id": new_id()', '"booking_id": next_id()'), 'def book_seat', `COUNTER = 0


def next_id():
    global COUNTER
    COUNTER += 1
    return "booking-" + str(COUNTER)


def book_seat`)
const TINY_SPACE_BOOKING = swap(swap(BOOKING_SERVICE.replace('from katta import', 'import random\nfrom katta import'), '"booking_id": new_id()', '"booking_id": "booking-" + str(random.randrange(4))'), 'new_id, ', '')

// Each wrong design is the reference with one mistake. expect is the verdict and, for a failed correctness test, the id of the test that must be named.
// atCaps: the design must still fail when every setting is raised to the judge file's caps (it is wrong by design, not by size)
const WRONG = [
  {
    id: 'long-ttl',
    why: 'the cache keeps a seat map for a minute, so fans pick seats that were taken a minute ago; the page allows 2 seconds',
    files: { 'map_cache.py': cacheWith('ttl_seconds=2', 'ttl_seconds=60') },
    expect: { verdict: 'Wrong Answer', test: 'a-seat-map-is-at-most-2-seconds-old' },
  },
  {
    id: 'one-shard',
    why: 'one primary takes 1,000 writes a second and the 10 am rush books 1,200',
    canvas: (c) => { node1(c, 'db').props = { shards: 1, replicas: 1 } },
    expect: { verdict: "Doesn't Scale", test: 'rush-hour' },
  },
  {
    id: 'no-cache',
    why: 'every seat map is built from the store: at the rush that is about 8,000 reads a second on top of 1,200 writes, more than the two shards the caps allow can answer',
    files: { 'map_service.py': NO_CACHE_MAP, 'map_cache.py': null },
    canvas: noCache,
    expect: { verdict: "Doesn't Scale", test: 'rush-hour' },
    atCaps: true,
  },
  {
    id: 'no-index',
    why: 'the map is looked up by show_id and the table has no index on it: every map that misses reads every sold seat, a hundred times the cost of an indexed read',
    files: { 'seats_db.py': swap(SCHEMA, 'show_id: str = index()', 'show_id: str') },
    expect: { verdict: "Doesn't Scale", test: 'peak' },
    atCaps: true,
  },
  {
    id: 'one-database-no-replica',
    why: 'a store with no replica is a single point of failure for every map and every booking',
    canvas: (c) => { node1(c, 'db').props = { shards: 2, replicas: 0 } },
    expect: { verdict: 'Not Fault Tolerant', test: 'one-down' },
  },
  {
    id: 'misses-read-the-primary-only',
    why: 'the replica is not read from, so when the cache restarts every map is rebuilt from the primaries alone',
    canvas: (c) => { node1(c, 'db').props = { shards: 2, replicas: 1, readFromReplicas: false } },
    expect: { verdict: 'Not Fault Tolerant', test: 'the-cache-restarts' },
  },
  {
    id: 'one-cache-node',
    why: 'a single cache node is a single point of failure: when it is lost no map has a path through the cache, and every read arrives at the store at once',
    canvas: (c) => { node1(c, 'mc').props = { nodes: 1 } },
    expect: { verdict: 'Not Fault Tolerant', test: 'one-down' },
  },
  {
    id: 'all-servers-in-one-zone',
    why: 'every server sits in zone A, so when that zone is lost nothing can be read or booked, though the store behind them is fine',
    canvas: (c) => { for (const id of ['m2', 'b2']) node1(c, id).parent = 'za' },
    expect: { verdict: 'Not Fault Tolerant', test: 'zone-down' },
  },
  {
    id: 'tight-servers',
    why: 'too few map servers in each zone run so hot at the rush that the slowest maps wait longer than the 150 ms the page allows',
    canvas: (c) => { node1(c, 'm1').props = { instances: 9 }; node1(c, 'm2').props = { instances: 9 } },
    expect: { verdict: "Doesn't Scale", test: 'rush-hour' },
  },
  {
    id: 'seats-sold-from-the-stale-map',
    why: 'the booking trusts the cached seat map instead of the database: a fan whose map is a second old books a seat that was just taken, and the seat is sold twice',
    files: { 'booking_service.py': STALE_BOOKING },
    canvas: staleCanvas,
    expect: { verdict: 'Wrong Answer', test: 'a-stale-seat-map-cannot-sell-a-seat-twice' },
  },
  {
    id: 'last-booking-wins',
    why: 'nothing checks whether the seat is taken, so the second fan gets a booking for a seat the first fan holds',
    files: { 'booking_service.py': LAST_WINS_BOOKING },
    expect: { verdict: 'Wrong Answer', test: 'a-taken-seat-is-refused' },
  },
  {
    id: 'a-retry-is-told-the-seat-is-taken',
    why: 'a fan whose answer was lost asks again and is refused a seat that is theirs',
    files: { 'booking_service.py': RETRY_REFUSED_BOOKING },
    expect: { verdict: 'Wrong Answer', test: 'a-retry-is-the-same-booking' },
  },
  {
    id: 'refused-fan-takes-the-seat-over',
    why: 'the seat is written to the new fan before the refusal, so the fan who was refused now holds the first fan\'s booking',
    files: { 'booking_service.py': WRITE_THEN_CHECK_BOOKING },
    expect: { verdict: 'Wrong Answer', test: 'a-refused-fan-leaves-the-first-booking-alone' },
  },
  {
    id: 'ids-from-a-counter-in-a-variable',
    why: 'the service runs as two copies and each counts alone, so two fans get the same booking id',
    files: { 'booking_service.py': COUNTER_BOOKING, 'seats_db.py': SCHEMA_ID_NOT_UNIQUE },
    expect: { verdict: 'Wrong Answer', test: 'booking-ids-never-repeat' },
  },
  {
    id: 'ids-from-a-tiny-space',
    why: 'booking ids are drawn from a few values, so they repeat long before the crore of bookings the page allows',
    files: { 'booking_service.py': TINY_SPACE_BOOKING, 'seats_db.py': SCHEMA_ID_NOT_UNIQUE },
    expect: { verdict: 'Wrong Answer', test: 'booking-ids-never-repeat' },
  },
  {
    id: 'bookings-only-in-the-cache',
    why: 'the cache is used as the database, so every booking is gone when it is emptied and the seat is sold again',
    files: { 'map_service.py': CACHE_ONLY_MAP, 'booking_service.py': CACHE_ONLY_BOOKING, 'seats_db.py': null },
    canvas: cacheOnlyCanvas,
    expect: { verdict: 'Wrong Answer', test: 'a-booking-survives-the-cache-being-emptied' },
  },
  {
    id: 'bookings-kept-in-a-python-variable',
    why: 'the sales are a dict inside the service, which runs as two copies: a seat booked on one copy is still free on the other',
    files: { 'map_service.py': MEMORY_SERVICE, 'booking_service.py': null, 'seats_db.py': null, 'map_cache.py': null },
    canvas: memoryCanvas,
    expect: { verdict: 'Wrong Answer', test: 'a-booking-takes-the-seat' },
  },
  {
    id: 'missing-cache-wiring',
    why: 'the map service reads the cache but the canvas has no arrow to it',
    canvas: (c) => { dropEdge(c, 'm1', 'mc'); dropEdge(c, 'm2', 'mc') },
    expect: { verdict: 'Wiring Error' },
  },
]

// hidden tests no wrong design above is stopped by, each with the reason (the calibration test checks this list is exact)
const UNGUARDED = {}

// the kinds of generic test (JUDGE.md 8.9) no wrong design above is stopped by, each with the reason; same exactness check as UNGUARDED
const UNGUARDED_GENERIC = {
  restart: 'only a design whose state lives in the service itself loses a booking at a restart, and two copies already fail it on the very first scenario (a seat booked on one copy is free on the other)',
  cacheFlush: 'only a design that keeps the bookings in the cache loses them when it is emptied, and the problem\'s own hidden test a-booking-survives-the-cache-being-emptied is written for exactly that and runs before the generic one',
  retry: 'a booking is set once per seat, so a repeat is the same booking and the only way to break it is to refuse or change it, which the visible test a-retry-is-the-same-booking already fails and runs before the derived ones',
}

module.exports = { UNGUARDED, UNGUARDED_GENERIC, slug: SLUG, lookup, canvas, files, SOURCES, WRONG, startingFiles: (judge) => templateFiles(judge, files(), (name) => KINDS[name]), swap, node: node1 }
