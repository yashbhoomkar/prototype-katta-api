// Calibration designs for content/judges/paste-bin.json (JUDGE.md 8.4): a reference design, the starting design and wrong designs
// Why this file exists: same as orderStatus.js; the judge file's tests and caps are measured against real designs, so a known-right design is Accepted and
// each known mistake gets exactly its verdict and test. It is test code: nothing here is served to readers.
const path = require('path')
const { loadComponents } = require('../../services/componentStore')
const { templateFiles } = require('./kit')

const lookup = loadComponents(path.join(__dirname, '..', '..', '..', 'content', 'components.json')).lookup
const SLUG = 'paste-bin'

const node = (id, component, extra = {}) => ({ id, component, pos: [0, 0, 0], ...extra })

// The reference canvas: two zones, each with a server of the opening service and one of the creating service, one SQL database with a replica and a
// two-node paste cache outside the zones, so every part on a request path survives losing one unit or one whole zone (JUDGE.md 5.5). The opening and the
// creating are separate services because opens are 99 x the creates and the two grow differently.
const canvas = () => ({
  v: 1,
  nodes: [
    node('viewer', 'client', { app: 'viewer_app' }),
    node('author', 'client', { app: 'author_app' }),
    node('lb', 'load-balancer'),
    node('o1', 'server', { file: 'open_service.py', parent: 'za', props: { instances: 20 } }),
    node('o2', 'server', { file: 'open_service.py', parent: 'zb', props: { instances: 20 } }),
    node('c1', 'server', { file: 'create_service.py', parent: 'za', props: { instances: 2 } }),
    node('c2', 'server', { file: 'create_service.py', parent: 'zb', props: { instances: 2 } }),
    node('db', 'sql-database', { file: 'pastes_db.py', props: { replicas: 1 } }),
    node('pc', 'cache', { file: 'paste_cache.py', props: { nodes: 2 } }),
  ],
  groups: [
    { id: 'za', kind: 'zone', label: 'Zone A', pos: [0, 0, 0], size: [1, 1] },
    { id: 'zb', kind: 'zone', label: 'Zone B', pos: [0, 0, 0], size: [1, 1] },
  ],
  edges: [
    ['viewer', 'lb'], ['author', 'lb'], ['lb', 'o1'], ['lb', 'o2'], ['lb', 'c1'], ['lb', 'c2'],
    ['o1', 'pc'], ['o2', 'pc'], ['o1', 'db'], ['o2', 'db'], ['c1', 'db'], ['c2', 'db'],
  ].map(([from, to]) => ({ from, to })),
})

// the opening side: the hot path. One cache lookup, the database only on a miss.
const OPEN = `from katta import db, cache, UserError


def get_paste(id):
    pastes = cache("paste_cache")
    body = pastes.get(id)
    if body is None:
        # a miss: the one database read of an open, then kept for the next engineer who opens the same incident paste
        row = db("pastes_db").Pastes.get(id)
        if row is None:
            raise UserError("not_found")
        body = row["body"]
        # a paste never changes, so whatever is cached is never stale and the cache's own lifetime is the only limit
        pastes.set(id, body)
    return {"id": id, "body": body}
`

// the creating side: one id that has never been used, written once
const CREATE = `from katta import db, new_id


def create_paste(body):
    # a long id from the generator (48 bits), never a short random one: with crores of pastes a short id would repeat, and the table's key would then refuse the write
    paste_id = new_id()[3:]
    db("pastes_db").Pastes.insert({"id": paste_id, "body": body})
    return {"id": paste_id}
`

const SCHEMA = `from katta import Table, key


class Pastes(Table):
    # the id is the key: every open is one lookup by it, and a repeated id is refused instead of overwriting a paste
    id: str = key()
    body: str
`

const SOURCES = {
  'open_service.py': OPEN,
  'create_service.py': CREATE,
  'pastes_db.py': SCHEMA,
  // 1,000,000 is the hot set (10 GB at 10 KB each) the problem names, so the full hit ratio is earned; 1 hour is the reference lifetime and a paste never changes, so it is never stale
  'paste_cache.py': 'from katta import Cache\n\n# 1,000,000 holds every hot paste at once; 1 hour is the lifetime the judge needs for the full hit ratio, and a paste never changes so it is never stale\ncache = Cache(ttl_seconds=3600, eviction="lru", max_items=1_000_000)\n',
}

// which template each file starts as (its part decides, JUDGE.md 3)
const KINDS = { 'open_service.py': 'service', 'create_service.py': 'service', 'pastes_db.py': 'schema', 'paste_cache.py': 'cache' }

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
// removes one arrow, which is how the wiring and fault-tolerance mistakes are made
const dropEdge = (c, from, to) => { c.edges = c.edges.filter((e) => !(e.from === from && e.to === to)) }

// the cache-as-the-database mistake: a paste lives only in the cache, so it is gone when the cache is emptied
const CACHE_ONLY_OPEN = `from katta import cache, UserError


def get_paste(id):
    body = cache("paste_cache").get(id)
    if body is None:
        raise UserError("not_found")
    return {"id": id, "body": body}
`
const CACHE_ONLY_CREATE = `from katta import cache, new_id


def create_paste(body):
    paste_id = new_id()[3:]
    cache("paste_cache").set(paste_id, body, ttl=100000)
    return {"id": paste_id}
`

// the cache's file with one setting changed, so a wrong cache differs from the reference in that line only
const cacheWith = (from, to) => swap(SOURCES['paste_cache.py'], from, to)

// Each wrong design is the reference with one mistake. expect is the verdict and, for a failed correctness test, the id of the test that must be named.
// atCaps: the design must still fail when every setting is raised to the judge file's caps (it is wrong by design, not by size)
const WRONG = [
  {
    id: 'small-cache',
    why: 'the cache holds 200,000 pastes, a fifth of the 10 lakh hot ones (2 GB of the 10 GB at 10 KB each): four opens in five miss, and at the rush (3 x the peak) the database is asked for more reads a second than a primary and its one allowed replica can answer',
    files: { 'paste_cache.py': cacheWith('max_items=1_000_000', 'max_items=200_000') },
    expect: { verdict: "Doesn't Scale", test: 'rush-hour' },
    atCaps: true,
  },
  {
    id: 'no-cache',
    why: 'every open goes to the database, which at the rush (3 x the peak) must answer more reads a second than one primary and its one allowed replica can',
    files: { 'open_service.py': swap(swap(swap(OPEN, '    pastes = cache("paste_cache")\n    body = pastes.get(id)\n    if body is None:\n', '    body = None\n    if body is None:\n'), '        pastes.set(id, body)\n', ''), 'from katta import db, cache, UserError', 'from katta import db, UserError') },
    canvas: (c) => { c.nodes = c.nodes.filter((n) => n.id !== 'pc'); c.edges = c.edges.filter((e) => e.to !== 'pc') },
    expect: { verdict: "Doesn't Scale", test: 'rush-hour' },
    atCaps: true,
  },
  {
    id: 'cache-expires-in-seconds',
    why: 'the cache forgets a paste after 30 seconds, though nothing ever changes and the same pastes are opened again all day: almost every open misses and reaches the database',
    files: { 'paste_cache.py': cacheWith('ttl_seconds=3600', 'ttl_seconds=30') },
    expect: { verdict: "Doesn't Scale", test: 'rush-hour' },
    atCaps: true,
  },
  {
    id: 'one-database-no-replica',
    why: 'a single database with no replica is a single point of failure for every paste',
    canvas: (c) => { node1(c, 'db').props = { replicas: 0 } },
    expect: { verdict: 'Not Fault Tolerant', test: 'one-down' },
  },
  {
    id: 'one-small-open-server',
    why: 'one instance of the opening service cannot take the peak',
    canvas: (c) => { for (const e of [['lb', 'o2'], ['o2', 'pc'], ['o2', 'db']]) dropEdge(c, e[0], e[1]); c.nodes = c.nodes.filter((n) => n.id !== 'o2'); node1(c, 'o1').props = { instances: 1 } },
    expect: { verdict: "Doesn't Scale", test: 'peak' },
  },
  {
    id: 'ids-from-a-tiny-space',
    why: 'an id is two hex characters (256 of them), so within forty pastes two share an id, and the later paste is lost or overwrites the earlier',
    files: { 'create_service.py': swap(CREATE, 'new_id()[3:]', 'new_id()[3:5]') },
    expect: { verdict: 'Wrong Answer', test: 'ids-never-repeat' },
  },
  {
    id: 'ids-counted-in-a-python-variable',
    why: 'the next id is a counter kept in the service: it runs as two copies (one a zone), so both hand out the same ids, and the second write of one is refused',
    files: { 'create_service.py': swap(swap(CREATE, 'from katta import db, new_id\n', 'from katta import db\n\nNEXT = [0]\n'), '    paste_id = new_id()[3:]\n', '    NEXT[0] += 1\n    paste_id = "p" + str(NEXT[0])\n') },
    expect: { verdict: 'Runtime Error', test: 'two-pastes-stay-apart' },
  },
  {
    id: 'pastes-only-in-the-cache',
    why: 'the cache is used as the database, so a created paste is gone when the cache is emptied',
    files: { 'open_service.py': CACHE_ONLY_OPEN, 'create_service.py': CACHE_ONLY_CREATE, 'pastes_db.py': null },
    canvas: (c) => { c.nodes = c.nodes.filter((n) => n.id !== 'db'); c.edges = c.edges.filter((e) => e.from !== 'db' && e.to !== 'db'); c.edges.push({ from: 'c1', to: 'pc' }, { from: 'c2', to: 'pc' }) },
    expect: { verdict: 'Wrong Answer', test: 'open-after-the-cache-is-emptied' },
  },
  {
    id: 'long-paste-cut-short',
    why: 'the text is stored in a short column: only its first 1,000 characters are kept, so a paste of 10 KB comes back cut',
    files: { 'create_service.py': swap(CREATE, '"body": body}', '"body": body[:1000]}') },
    expect: { verdict: 'Wrong Answer', test: 'a-long-paste-comes-back-whole' },
  },
  {
    id: 'missing-open-wiring',
    why: 'the opening service reads the cache but the canvas has no arrow to it',
    canvas: (c) => { dropEdge(c, 'o1', 'pc'); dropEdge(c, 'o2', 'pc') },
    expect: { verdict: 'Wiring Error' },
  },
]

// hidden tests no wrong design above is stopped by, each with the reason (the calibration test checks this list is exact)
const UNGUARDED = {}

// the kinds of generic test (JUDGE.md 8.9) no wrong design above is stopped by, each with the reason; same exactness check as UNGUARDED
const UNGUARDED_GENERIC = {
  restart: 'only a design whose state lives in the service itself loses a paste at a restart, and two copies already fail it on the first open (pastes made on one copy are opened on the other)',
  cacheFlush: 'only a design that keeps pastes in the cache loses them when it is emptied, and the problem\'s own hidden test open-after-the-cache-is-emptied is written for exactly that and runs before the generic one',
}

module.exports = { UNGUARDED, UNGUARDED_GENERIC, slug: SLUG, lookup, canvas, files, SOURCES, WRONG, startingFiles: (judge) => templateFiles(judge, files(), (name) => KINDS[name]), swap, node: node1 }
