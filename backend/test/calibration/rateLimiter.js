// Calibration designs for content/judges/rate-limiter.json (JUDGE.md 8.4): a reference design, the starting design and wrong designs
// Why this file exists: same as orderStatus.js; the judge file's tests and caps are measured against real designs, so a known-right design is Accepted and
// each known mistake gets exactly its verdict and test. It is test code: nothing here is served to readers.
const path = require('path')
const { loadComponents } = require('../../services/componentStore')
const { templateFiles } = require('./kit')

const lookup = loadComponents(path.join(__dirname, '..', '..', '..', 'content', 'components.json')).lookup
const SLUG = 'rate-limiter'

const node = (id, component, extra = {}) => ({ id, component, pos: [0, 0, 0], ...extra })

// The reference canvas: two zones, each with servers of the checking service and of the usage service, one wide-column cluster (the partitioned store of the
// problem) outside the zones, so every part on a request path survives losing one unit or one whole zone (JUDGE.md 5.5). Checks are 199 x the usage reads, so
// the two are separate services that grow separately. There is no cache on purpose: the problem's route must end at a database (the page says why).
const canvas = () => ({
  v: 1,
  nodes: [
    node('caller', 'client', { app: 'api_caller' }),
    node('board', 'client', { app: 'dashboard' }),
    node('lb', 'load-balancer'),
    node('k1', 'server', { file: 'check_service.py', parent: 'za', props: { instances: 40 } }),
    node('k2', 'server', { file: 'check_service.py', parent: 'zb', props: { instances: 40 } }),
    node('u1', 'server', { file: 'usage_service.py', parent: 'za', props: { instances: 2 } }),
    node('u2', 'server', { file: 'usage_service.py', parent: 'zb', props: { instances: 2 } }),
    node('kv', 'wide-column-database', { file: 'counters_db.py', props: { nodes: 6 } }),
  ],
  groups: [
    { id: 'za', kind: 'zone', label: 'Zone A', pos: [0, 0, 0], size: [1, 1] },
    { id: 'zb', kind: 'zone', label: 'Zone B', pos: [0, 0, 0], size: [1, 1] },
  ],
  edges: [
    ['caller', 'lb'], ['board', 'lb'], ['lb', 'k1'], ['lb', 'k2'], ['lb', 'u1'], ['lb', 'u2'],
    ['k1', 'kv'], ['k2', 'kv'], ['u1', 'kv'], ['u2', 'kv'],
  ].map(([from, to]) => ({ from, to })),
})

// the checking side: the hot path, one read and one write of the user's own row, the whole count in the store
const CHECK = `from katta import db, now

LIMIT = 100  # the page's rule: a user may make 100 calls in a minute
WINDOW_SECONDS = 60  # the counter lives for one minute, so the row says which minute it counts


def check(user_id):
    counters = db("counters_db").Counters
    window = int(now() // WINDOW_SECONDS)
    row = counters.get(user_id)
    if row is None:
        calls = 1
        counters.insert({"user_id": user_id, "window": window, "calls": calls})
    elif row["window"] != window:
        # a new minute: the old count is dead, so start from one instead of adding to it
        calls = 1
        counters.update(user_id, window=window, calls=calls)
    else:
        calls = row["calls"] + 1
        counters.update(user_id, calls=calls)
    # a refused call still counts, as the page says every check counts; only the answer changes
    return {"allowed": calls <= LIMIT, "calls": calls}
`

// the dashboard side: reads the same row, and shows zero for a minute that has passed
const USAGE = `from katta import db, now

WINDOW_SECONDS = 60  # the same minute as the checks, or the dashboard would show a count the limiter has already dropped


def get_usage(user_id):
    row = db("counters_db").Counters.get(user_id)
    window = int(now() // WINDOW_SECONDS)
    # a row from an earlier minute is not this minute's usage, even though it is still in the store
    calls = row["calls"] if row is not None and row["window"] == window else 0
    return {"user_id": user_id, "calls": calls}
`

const SCHEMA = `from katta import Table, key


class Counters(Table):
    # the user is the key: every check is one lookup by it, so the cluster can spread users over its nodes
    user_id: str = key()
    window: int
    calls: int
`

const SOURCES = {
  'check_service.py': CHECK,
  'usage_service.py': USAGE,
  'counters_db.py': SCHEMA,
}

// which template each file starts as (its part decides, JUDGE.md 3)
const KINDS = { 'check_service.py': 'service', 'usage_service.py': 'service', 'counters_db.py': 'schema', 'counter_cache.py': 'cache' }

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
    expect: { verdict: 'Wrong Answer', test: 'generic-flush-first-call-is-counted' },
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
  restart: 'only a design whose state lives in the service itself loses a count at a restart, and two copies already fail it on the very first scenario (a call counted on one copy is not seen by the other)',
}

module.exports = { UNGUARDED, UNGUARDED_GENERIC, slug: SLUG, lookup, canvas, files, SOURCES, WRONG, startingFiles: (judge) => templateFiles(judge, files(), (name) => KINDS[name]), swap, node: node1 }
