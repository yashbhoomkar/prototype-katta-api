// Calibration designs for content/judges/rate-limiter.json (JUDGE.md 8.4): a reference design, the starting design and wrong designs
// Why this file exists: same as orderStatus.js; the judge file's tests and caps are measured against real designs, so a known-right design is Accepted and
// each known mistake gets exactly its verdict and test. The wrong designs are test code, never served; the reference is the one design that is (content/solutions).
const path = require('path')
const { loadComponents } = require('../../services/componentStore')
const { templateFiles, loadSolution } = require('./kit')

const lookup = loadComponents(path.join(__dirname, '..', '..', '..', 'content', 'components.json')).lookup
const SLUG = 'rate-limiter'

const node = (id, component, extra = {}) => ({ id, component, pos: [0, 0, 0], ...extra })

// The reference design (canvas and files) is content, content/solutions/<slug>.json, because readers are shown it once they are signed in
// Why it is read from there and not written here: one source means CI keeps proving that the design readers are served is Accepted, and the wrong designs
// below are made from the very text readers see, so the two can never drift apart
const SOLUTION = loadSolution(SLUG)
const canvas = () => structuredClone(SOLUTION.canvas)
const SOURCES = SOLUTION.files.files

// the checking side: the hot path, one read and one write of the user's own row, the whole count in the store
const CHECK = SOURCES['check_service.py']

// the dashboard side: reads the same row, and shows zero for a minute that has passed
const USAGE = SOURCES['usage_service.py']

const SCHEMA = SOURCES['counters_db.py']

// which template each file starts as (its part decides, JUDGE.md 3)
const KINDS = { 'check_service.py': 'service', 'usage_service.py': 'service', 'counters_db.py': 'schema', 'counter_cache.py': 'cache', 'usage_cache.py': 'cache' }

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
// replaces the store with another component, keeping its file and arrows, so a wrong store differs from the reference in the store only
const storeAs = (c, component, props) => { const n = node1(c, 'kv'); n.component = component; n.props = props }

// the cache-as-the-database mistake: the counters live in a cache with a time-to-live, which is what the page's route rule forbids
const CACHE_CHECK = `from katta import cache, now

LIMIT = 100

def check(user_id):
    counters = cache("counter_cache")
    window = int(now() // 60)
    row = counters.get(user_id)
    calls = row["calls"] + 1 if row is not None and row["window"] == window else 1
    counters.set(user_id, {"window": window, "calls": calls})
    return {"allowed": calls <= LIMIT, "calls": calls}
`
const CACHE_USAGE = `from katta import cache, now

def get_usage(user_id):
    row = cache("counter_cache").get(user_id)
    window = int(now() // 60)
    calls = row["calls"] if row is not None and row["window"] == window else 0
    return {"user_id": user_id, "calls": calls}
`

// the Python-variable mistake: the counts live in the service's memory, but the service runs as two copies and each has its own
const MEMORY_CHECK = `from katta import now

LIMIT = 100
COUNTS = {}

def check(user_id):
    window = int(now() // 60)
    row = COUNTS.get(user_id)
    calls = row[1] + 1 if row is not None and row[0] == window else 1
    COUNTS[user_id] = (window, calls)
    return {"allowed": calls <= LIMIT, "calls": calls}
`


// ---- correct designs (JUDGE.md 8.4): the judge forces no answer, so each of these must be Accepted with every test passed ----

// (b) the last 60 seconds counted back from each call: a user's row keeps the times of the calls, so there is no clock edge to reset at
const LOG_SCHEMA = `from katta import Table, key


class Counters(Table):
    # the user is the key, as in the reference; the row holds one time for each call of the last minute
    user_id: str = key()
    times: list
`
const LOG_CHECK = `from katta import db, now

LIMIT = 100  # the page's rule: a user may make 100 calls in a minute
WINDOW_SECONDS = 60  # a call counts for the 60 seconds after it, counted back from each new call


def check(user_id):
    # a sliding window: no clock edge, so a user cannot make 100 calls just before a minute ends and 100 more just after it
    counters = db("counters_db").Counters
    t = now()
    row = counters.get(user_id)
    # only the calls of the last minute count; older times are dropped here, so the row never grows past what one minute holds
    recent = [x for x in row["times"] if x > t - WINDOW_SECONDS] if row is not None else []
    # a refused call is kept too, as the page says every check counts
    recent.append(t)
    if row is None:
        counters.insert({"user_id": user_id, "times": recent})
    else:
        counters.update(user_id, times=recent)
    return {"allowed": len(recent) <= LIMIT, "calls": len(recent)}
`
const LOG_USAGE = `from katta import db, now

WINDOW_SECONDS = 60  # the same minute as the checks


def get_usage(user_id):
    # a read of the same row: the calls of the last minute, counted without changing anything
    row = db("counters_db").Counters.get(user_id)
    t = now()
    calls = len([x for x in row["times"] if x > t - WINDOW_SECONDS]) if row is not None else 0
    return {"user_id": user_id, "calls": calls}
`

// (c) one kind of server for both endpoints, written as folders with a helper file, and a row for each user and minute
const MINUTE_HELPER = `from katta import now

WINDOW_SECONDS = 60  # one clock minute


def row_key(user_id):
    # one row for each user and minute: the minute is part of the key, so a new minute is a new row and no count is ever reset or added to
    # the # keeps the two parts apart, so user "a1" in minute 5 and user "a" in minute 15 can never share a row
    return user_id + "#" + str(int(now() // WINDOW_SECONDS))
`
const SERVER_ROUTES = `from katta import db, app
from .minute import row_key

LIMIT = 100  # the page's rule: a user may make 100 calls in a minute


@app.post("/users/{user_id}/check")
def count_call(user_id):
    # the gateway's call: one read and one write of this minute's row
    counters = db("counters_db").Counters
    slot = row_key(user_id)
    row = counters.get(slot)
    calls = 1 if row is None else row["calls"] + 1
    if row is None:
        counters.insert({"slot": slot, "calls": calls})
    else:
        counters.update(slot, calls=calls)
    # a refused call counts too, and is a normal answer
    return {"allowed": calls <= LIMIT, "calls": calls}


@app.get("/users/{user_id}/usage")
def show_usage(user_id):
    # a read of this minute's row, which does not exist yet for a user with no calls: that is zero
    row = db("counters_db").Counters.get(row_key(user_id))
    return {"user_id": user_id, "calls": row["calls"] if row is not None else 0}
`
const SERVER_SCHEMA = `from katta import Table, key


class Counters(Table):
    # the key is the user and the minute together; old minutes' rows stay (a real store would expire them), and no check or read ever looks at them
    slot: str = key()
    calls: int
`
// the canvas of (c): the same load balancer, zones and store, with one kind of server in each zone
// 40 in each zone, as the reference's checking servers: the dashboard's reads add only 0.5 % to what they carry
const serverCanvas = (c) => {
  const keep = new Set(['caller', 'board', 'lb', 'kv'])
  c.nodes = c.nodes.filter((n) => keep.has(n.id))
  node1(c, 'kv').file = 'counters_db/tables.py'
  c.nodes.push(node('s1', 'server', { pos: [20, 0, 4], parent: 'za', props: { instances: 40 }, file: 'limiter_server/routes.py' }), node('s2', 'server', { pos: [20, 0, 20], parent: 'zb', props: { instances: 40 }, file: 'limiter_server/routes.py' }))
  c.edges = c.edges.filter((e) => keep.has(e.from) && keep.has(e.to))
  for (const s of ['s1', 's2']) c.edges.push({ from: 'lb', to: s }, { from: s, to: 'kv' })
}

// (d) the reference with a cache in front of the dashboard's read: the page lets the dashboard be a minute old, so a count may be kept for 60 seconds and no longer
const USAGE_CACHE = `from katta import Cache

# 60 seconds is all the page allows: the dashboard may be a minute old and no more; the checks never touch this cache, so what is kept is only a copy of a row
cache = Cache(ttl_seconds=60, eviction="lru", max_items=100_000)
`
const CACHED_USAGE = `from katta import db, cache, now, Unavailable, Timeout

WINDOW_SECONDS = 60  # the same minute as the checks, or the dashboard would show a count the limiter has already dropped


def get_usage(user_id):
    shown = cache("usage_cache")
    try:
        found = shown.get(user_id)
    except (Unavailable, Timeout):
        # the cache is only a shortcut for the dashboard: when it does not answer, the row in the database still has the count
        found = None
    if found is not None:
        return found
    row = db("counters_db").Counters.get(user_id)
    window = int(now() // WINDOW_SECONDS)
    # a row from an earlier minute is not this minute's usage, even though it is still in the store
    found = {"user_id": user_id, "calls": row["calls"] if row is not None and row["window"] == window else 0}
    try:
        shown.set(user_id, found)
    except (Unavailable, Timeout):
        # the dashboard is answered all the same; the next read tries to keep the count again
        pass
    return found
`
// the canvas of (d) and of the wrong designs made from it: a cache node, with an arrow from each usage server
const cachedCanvas = (c) => {
  c.nodes.push(node('uc', 'cache', { pos: [30, 0, 41], file: 'usage_cache.py', props: { nodes: 2 } }))
  c.edges.push({ from: 'u1', to: 'uc' }, { from: 'u2', to: 'uc' })
}

// Designs that must be Accepted with every test passed, and with no hint but the ones an entry names (the judge never forces one answer).
// Each file list is the change from the reference: files given are replaced or added, null removes one. The correct-designs test runs each one the way it runs the reference.
const CORRECT = [
  {
    id: 'reference',
    why: 'the reference: one row for each user with the number of the clock minute it counts, two kinds of server, one wide-column cluster and no cache',
    files: {},
  },
  {
    id: 'sliding-window-log',
    why: 'the row keeps the time of each call of the last 60 seconds and counts those, so there is no clock edge: a count that is right for any second the minute starts at; the other rules are the reference\'s',
    files: { 'check_service.py': LOG_CHECK, 'usage_service.py': LOG_USAGE, 'counters_db.py': LOG_SCHEMA },
  },
  {
    id: 'one-server-row-per-minute',
    why: 'one kind of server for both endpoints, written as folders with a helper file, and a row for each user and minute (a new minute is a new row, nothing is reset); the other rules are the reference\'s',
    files: { 'check_service.py': null, 'usage_service.py': null, 'counters_db.py': null, 'limiter_server/routes.py': SERVER_ROUTES, 'limiter_server/minute.py': MINUTE_HELPER, 'counters_db/tables.py': SERVER_SCHEMA },
    canvas: serverCanvas,
    // advice, not a verdict: the judge notes that one server carries both a hot write and a rare read, which is the design's own choice
    hints: ['split_candidate'],
  },
  {
    id: 'dashboard-cache-60s',
    why: 'the dashboard\'s read is kept in a cache for 60 seconds (the page lets it be a minute old) and read from the database when the cache does not answer; the checks never touch the cache',
    files: { 'usage_service.py': CACHED_USAGE, 'usage_cache.py': USAGE_CACHE },
    canvas: cachedCanvas,
  },
]

// Each wrong design is the reference with one mistake. expect is the verdict and, for a failed correctness test, the id of the test that must be named.
// atCaps: the design must still fail when every setting is raised to the judge file's caps (it is wrong by design, not by size)
const WRONG = [
  {
    id: 'sql-counters',
    why: 'every check is a write, and a SQL database takes 1,000 writes a second a shard: at the 4 shards the caps allow it is 4,000, far under the peak of about 11,900 checks a second',
    canvas: (c) => storeAs(c, 'sql-database', { replicas: 1 }),
    expect: { verdict: "Doesn't Scale", test: 'peak' },
    atCaps: true,
  },
  {
    id: 'counters-only-in-a-cache',
    why: 'the counters live in a cache, so the route ends at a cache and not at a database: a cache that is emptied forgets every count and lets every user start again',
    files: { 'check_service.py': CACHE_CHECK, 'usage_service.py': CACHE_USAGE, 'counters_db.py': null, 'counter_cache.py': 'from katta import Cache\n\ncache = Cache(ttl_seconds=120, eviction="lru", max_items=1_000_000)\n' },
    canvas: (c) => { c.nodes = c.nodes.filter((n) => n.id !== 'kv'); c.nodes.push(node('kv', 'cache', { file: 'counter_cache.py', props: { nodes: 2 } })) },
    // Runtime Error and not Wrong Answer: the dashboard's read has no database to fall back on, so a cache that times out fails it (and a design that does fall back to a database survives the emptying of the cache, so the derived flush test has no design of its own)
    expect: { verdict: 'Runtime Error', test: 'usage-while-the-cache-times-out' },
  },
  {
    id: 'counts-kept-in-a-python-variable',
    why: 'the counts are a dict inside the service, which runs as two copies (one in each zone): each copy counts its own share of a user\'s calls, so the limit is never reached where it should be',
    files: { 'check_service.py': MEMORY_CHECK },
    expect: { verdict: 'Wrong Answer', test: 'first-call-is-counted' },
  },
  {
    id: 'too-few-servers',
    why: 'six checking servers in each zone serve 6,000 calls a second between them, and the peak sends about 12,000',
    canvas: (c) => { node1(c, 'k1').props = { instances: 6 }; node1(c, 'k2').props = { instances: 6 } },
    expect: { verdict: "Doesn't Scale", test: 'peak' },
  },
  {
    id: 'tight-servers',
    why: 'fourteen checking servers in each zone run 85 % busy at the peak, so the slowest checks wait longer than the promise allows',
    canvas: (c) => { node1(c, 'k1').props = { instances: 14 }; node1(c, 'k2').props = { instances: 14 } },
    expect: { verdict: "Doesn't Scale", test: 'peak' },
  },
  {
    id: 'too-few-storage-nodes',
    why: 'four storage nodes hold the peak, but at 2 x the peak (every check is a read and a write) they are about 90 % busy and a check waits longer than the promise allows',
    canvas: (c) => { node1(c, 'kv').props = { nodes: 4 } },
    expect: { verdict: "Doesn't Scale", test: 'rush-hour' },
  },
  {
    id: 'one-usage-server',
    why: 'the dashboard\'s service runs as a single server in one zone, a single point of failure: when it dies the dashboard has no path at all',
    canvas: (c) => { for (const e of [['lb', 'u2'], ['u2', 'kv']]) dropEdge(c, e[0], e[1]); c.nodes = c.nodes.filter((n) => n.id !== 'u2'); node1(c, 'u1').props = { instances: 1 } },
    expect: { verdict: 'Not Fault Tolerant', test: 'one-down' },
  },
  {
    id: 'all-servers-in-one-zone',
    why: 'every server sits in zone A, so when that zone is lost no check can be answered, though the cluster behind them is fine',
    canvas: (c) => { for (const id of ['k2', 'u2']) node1(c, id).parent = 'za' },
    expect: { verdict: 'Not Fault Tolerant', test: 'zone-down' },
  },
  {
    id: 'limit-is-99',
    why: 'the check refuses when the count reaches the limit instead of passing it, so the 100th call of a minute is refused and a user gets 99',
    files: { 'check_service.py': swap(CHECK, '"allowed": calls <= LIMIT', '"allowed": calls < LIMIT') },
    expect: { verdict: 'Wrong Answer', test: 'the-101st-call-is-refused' },
  },
  {
    id: 'counts-never-restart',
    why: 'the row is never checked against the minute, so a user who was refused stays refused for ever',
    files: { 'check_service.py': swap(CHECK, '    elif row["window"] != window:', '    elif False:') },
    expect: { verdict: 'Wrong Answer', test: 'the-count-starts-again-next-minute' },
  },
  {
    id: 'users-share-sixteen-counters',
    why: 'the counter is keyed by a short code of the user (sixteen of them) to save rows, so users that share a code share a count',
    files: { 'check_service.py': swap(CHECK, 'def check(user_id):\n', 'def check(user_id):\n    user_id = "b" + str(sum(ord(ch) for ch in user_id) % 16)\n'),
      'usage_service.py': swap(USAGE, 'def get_usage(user_id):\n', 'def get_usage(user_id):\n    shown = user_id\n    user_id = "b" + str(sum(ord(ch) for ch in user_id) % 16)\n').replace('"user_id": user_id', '"user_id": shown') },
    expect: { verdict: 'Wrong Answer', test: 'forty-users-stay-apart' },
  },
  {
    id: 'blocked-user-stays-blocked',
    why: 'a user over the limit is turned away before the minute is looked at, so a user who made far more than 100 calls is refused for ever, though a user who made exactly 100 is let in next minute',
    files: { 'check_service.py': swap(CHECK, '    row = counters.get(user_id)\n', '    row = counters.get(user_id)\n    if row is not None and row["calls"] > LIMIT:\n        return {"allowed": False, "calls": row["calls"]}\n') },
    expect: { verdict: 'Wrong Answer', test: 'a-blocked-user-is-let-in-next-minute' },
  },
  {
    id: 'usage-ignores-the-minute',
    why: 'the dashboard shows the stored count whatever minute it is from, so a user who made no call this minute still shows last minute\'s calls',
    files: { 'usage_service.py': swap(USAGE, 'row["calls"] if row is not None and row["window"] == window else 0', 'row["calls"] if row is not None else 0') },
    expect: { verdict: 'Wrong Answer', test: 'usage-is-zero-after-the-minute-passes' },
  },
  {
    id: 'usage-cache-read-not-caught',
    why: 'the dashboard reads its cache with no fallback, so a cache that times out fails the read although the count is in the database',
    files: { 'usage_service.py': swap(CACHED_USAGE, '    try:\n        found = shown.get(user_id)\n    except (Unavailable, Timeout):\n        # the cache is only a shortcut for the dashboard: when it does not answer, the row in the database still has the count\n        found = None\n', '    found = shown.get(user_id)\n'), 'usage_cache.py': USAGE_CACHE },
    canvas: cachedCanvas,
    expect: { verdict: 'Runtime Error', test: 'usage-while-the-cache-times-out' },
  },
  {
    id: 'usage-cache-fill-not-caught',
    why: 'the read of the cache is guarded but keeping the count after a miss is not, so a cache that stays down fails the read at the very end of it, after the count was found',
    files: { 'usage_service.py': swap(CACHED_USAGE, '    try:\n        shown.set(user_id, found)\n    except (Unavailable, Timeout):\n        # the dashboard is answered all the same; the next read tries to keep the count again\n        pass\n', '    shown.set(user_id, found)\n'), 'usage_cache.py': USAGE_CACHE },
    canvas: cachedCanvas,
    expect: { verdict: 'Wrong Answer', test: 'usage-while-the-cache-is-down' },
  },
  {
    id: 'only-timeouts-are-caught',
    why: 'only a cache that times out is expected, so a cache that answers with an error (it is down) fails the read; a real cache fails in both ways',
    files: { 'usage_service.py': swap(swap(CACHED_USAGE, 'found = shown.get(user_id)\n    except (Unavailable, Timeout):', 'found = shown.get(user_id)\n    except Timeout:'), 'shown.set(user_id, found)\n    except (Unavailable, Timeout):', 'shown.set(user_id, found)\n    except Timeout:'), 'usage_cache.py': USAGE_CACHE },
    canvas: cachedCanvas,
    expect: { verdict: 'Wrong Answer', test: 'usage-while-the-cache-is-down' },
  },
  {
    id: 'dashboard-cache-lives-two-minutes',
    why: 'the dashboard\'s cache keeps a count for 90 seconds, longer than the page allows, so a count that is more than a minute old is still shown',
    files: { 'usage_service.py': CACHED_USAGE, 'usage_cache.py': swap(USAGE_CACHE, 'ttl_seconds=60', 'ttl_seconds=90') },
    canvas: cachedCanvas,
    expect: { verdict: 'Wrong Answer', test: 'the-dashboard-is-at-most-a-minute-old' },
  },
  {
    id: 'usage-counts-as-a-call',
    why: 'the dashboard reuses the check and takes away the call it just made, so every read adds a call to the user\'s count: the first read is right and the next is one too high',
    files: { 'usage_service.py': swap(swap(CHECK, 'def check(user_id):', 'def get_usage(user_id):'), '    return {"allowed": calls <= LIMIT, "calls": calls}\n', '    return {"user_id": user_id, "calls": calls - 1}\n') },
    expect: { verdict: 'Wrong Answer', test: 'reading-usage-is-not-a-call' },
  },
  {
    id: 'refusal-is-a-429',
    why: 'a refused call is answered with an HTTP error (429) and no count, instead of a normal answer, so the gateway cannot read the count it is told to expect with a refusal',
    files: { 'check_service.py': swap(swap(CHECK, 'from katta import db, now', 'from katta import db, now, HTTPException'), '    return {"allowed": calls <= LIMIT, "calls": calls}\n', '    if calls > LIMIT:\n        raise HTTPException(429, "rate_limited")\n    return {"allowed": True, "calls": calls}\n') },
    expect: { verdict: 'Wrong Answer', test: 'the-101st-call-is-refused' },
  },
  {
    id: 'refused-calls-are-not-counted',
    why: 'a call over the limit is refused but not written, so the stored count stops at 100 and the dashboard shows 100 for a user who made 101 calls',
    files: { 'check_service.py': swap(CHECK, '        calls = row["calls"] + 1\n        counters.update(user_id, calls=calls)\n', '        calls = row["calls"] + 1\n        if calls <= LIMIT:\n            counters.update(user_id, calls=calls)\n') },
    expect: { verdict: 'Wrong Answer', test: 'the-101st-call-is-refused' },
  },
  {
    id: 'missing-usage-wiring',
    why: 'the usage service reads the counters but the canvas has no arrow to the store',
    canvas: (c) => { dropEdge(c, 'u1', 'kv'); dropEdge(c, 'u2', 'kv') },
    expect: { verdict: 'Wiring Error' },
  },
]

// hidden tests no wrong design above is stopped by, each with the reason (the calibration test checks this list is exact)
const UNGUARDED = {}

// the kinds of generic test (JUDGE.md 8.9) no wrong design above is stopped by, each with the reason; same exactness check as UNGUARDED
const UNGUARDED_GENERIC = {
  cacheFlush: 'a count that lives only in a cache fails the visible usage-while-the-cache-times-out first, and any design that survives that read has the count in the database, so emptying the cache loses nothing',
  restart: 'only a design whose state lives in the service itself loses a count at a restart, and two copies already fail it on the very first scenario (a call counted on one copy is not seen by the other)',
}

module.exports = { CORRECT, UNGUARDED, UNGUARDED_GENERIC, slug: SLUG, lookup, canvas, files, SOURCES, WRONG, startingFiles: (judge) => templateFiles(judge, files(), (name) => KINDS[name]), swap, node: node1 }
