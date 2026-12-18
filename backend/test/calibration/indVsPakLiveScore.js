// Calibration designs for content/judges/ind-vs-pak-live-score.json (JUDGE.md 8.4): a reference design, the starting design and wrong designs
// Why this file exists: same as orderStatus.js; the judge file's tests and caps are measured against real designs, so a known-right design is Accepted and
// each known mistake gets exactly its verdict and test. It is test code: nothing here is served to readers.
const path = require('path')
const { loadComponents } = require('../../services/componentStore')
const { templateFiles } = require('./kit')

const lookup = loadComponents(path.join(__dirname, '..', '..', '..', 'content', 'components.json')).lookup
const SLUG = 'ind-vs-pak-live-score'

const node = (id, component, extra = {}) => ({ id, component, pos: [0, 0, 0], ...extra })

// The reference canvas: fans reach the score servers through a CDN and a load balancer, the scorer through the load balancer only. Two zones each hold score servers
// (the read spike, 12,499 a second: 88 servers answer 44,000, 3.5 times the peak) and two servers of the scorer's service (one update a second; two so that no server runs alone, JUDGE.md 5.6); the SQL database (one shard with a replica that serves the
// cache's misses) and the two-node score cache sit outside the zones, so every part on a request path survives losing one unit or one whole zone (JUDGE.md 5.5).
// Reads and updates are separate services because they differ by ten thousand to one and grow separately. The CDN is drawn because it is the story, but the judge passes
// requests through it (JUDGE.md 5.5): what is graded is the cache behind the servers.
const canvas = () => ({
  v: 1,
  nodes: [
    node('fan', 'client', { app: 'fan_app' }),
    node('scorer', 'client', { app: 'scorer_app' }),
    node('cdn', 'cdn'),
    node('lb', 'load-balancer'),
    node('r1', 'server', { file: 'score_service.py', parent: 'za', props: { instances: 44 } }),
    node('r2', 'server', { file: 'score_service.py', parent: 'zb', props: { instances: 44 } }),
    node('u1', 'server', { file: 'scorer_service.py', parent: 'za', props: { instances: 2 } }),
    node('u2', 'server', { file: 'scorer_service.py', parent: 'zb', props: { instances: 2 } }),
    node('db', 'sql-database', { file: 'scores_db.py', props: { shards: 1, replicas: 1 } }),
    node('sc', 'cache', { file: 'score_cache.py', props: { nodes: 2 } }),
  ],
  groups: [
    { id: 'za', kind: 'zone', label: 'Zone A', pos: [0, 0, 0], size: [1, 1] },
    { id: 'zb', kind: 'zone', label: 'Zone B', pos: [0, 0, 0], size: [1, 1] },
  ],
  edges: [
    ['fan', 'cdn'], ['cdn', 'lb'], ['scorer', 'lb'], ['lb', 'r1'], ['lb', 'r2'], ['lb', 'u1'], ['lb', 'u2'],
    ['r1', 'sc'], ['r2', 'sc'], ['r1', 'db'], ['r2', 'db'], ['u1', 'db'], ['u2', 'db'],
  ].map(([from, to]) => ({ from, to })),
})

// the read side: the hot path. One cache lookup; the store only on a miss, so ten scores are read from it a few times a second however many fans ask
const SCORE_SERVICE = `from katta import db, cache, UserError


def get_score(match_id):
    scores = cache("score_cache")
    row = scores.get(match_id)
    if row is None:
        # a miss: the one store read of a score, by key
        row = db("scores_db").Scores.get(match_id)
        if row is None:
            # a match nobody has scored is not cached: the first score must show as soon as it exists, not when a cached "nothing" expires
            raise UserError("not_found")
        # no clearing on an update: the score may be 5 seconds old, and the cache's own 2 seconds are what keep it that fresh
        scores.set(match_id, row)
    return {"match_id": row["match_id"], "score": row["score"], "updated_at": row["updated_at"]}
`

// the scorer's side: one write a second. The store is written first and only the store: the cache catches up when its entry expires
const SCORER_SERVICE = `from katta import db, now, DuplicateKeyError


def update_score(match_id, score):
    scores = db("scores_db").Scores
    row = {"match_id": match_id, "score": score, "updated_at": now()}
    try:
        # the first score of a match is an insert, the common case after that is the update below; a try and no read first, so the usual update is one write
        scores.insert(row)
    except DuplicateKeyError:
        # a later score replaces the old one in the same row and carries its own time, so a score always says when it was set
        scores.update(match_id, score=score, updated_at=row["updated_at"])
    return row
`

const SCHEMA = `from katta import Table, key


class Scores(Table):
    # the match is the key: one row per match, replaced by every update, and every read is one lookup by it
    match_id: str = key()
    score: str
    updated_at: float
`

const SOURCES = {
  'score_service.py': SCORE_SERVICE,
  'scorer_service.py': SCORER_SERVICE,
  'scores_db.py': SCHEMA,
  // a handful of matches, so 100 holds every score at once; 2 seconds is the cache's share of the 5 seconds the page allows, and the full hit ratio is earned from 2 s up
  'score_cache.py': 'from katta import Cache\n\n# a handful of matches, so 100 entries hold every score; 2 seconds is the most the cache adds to the 5 the page allows\ncache = Cache(ttl_seconds=2, eviction="lru", max_items=100)\n',
}

// which template each file starts as (its part decides, JUDGE.md 3)
const KINDS = { 'score_service.py': 'service', 'scorer_service.py': 'service', 'scores_db.py': 'schema', 'score_cache.py': 'cache' }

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
const cacheWith = (from, to) => swap(SOURCES['score_cache.py'], from, to)

// the no-cache mistake: every score is read from the store; the arrows to the cache go with it so the design has no dangling part
const noCache = (c) => { c.nodes = c.nodes.filter((n) => n.id !== 'sc'); c.edges = c.edges.filter((e) => e.to !== 'sc') }
const NO_CACHE_SERVICE = `from katta import db, UserError


def get_score(match_id):
    row = db("scores_db").Scores.get(match_id)
    if row is None:
        raise UserError("not_found")
    return {"match_id": row["match_id"], "score": row["score"], "updated_at": row["updated_at"]}
`

// the cache-as-the-database mistake: the scores live only in the cache, so they are gone when it is emptied and the fans are told the match has none
const CACHE_ONLY_SERVICE = `from katta import cache, UserError


def get_score(match_id):
    row = cache("score_cache").get(match_id)
    if row is None:
        raise UserError("not_found")
    return row
`
const CACHE_ONLY_SCORER = `from katta import cache, now

FOR_EVER = 10_000_000  # seconds: long enough that nothing expires inside a test


def update_score(match_id, score):
    row = {"match_id": match_id, "score": score, "updated_at": now()}
    cache("score_cache").set(match_id, row, ttl=FOR_EVER)
    return row
`
const cacheOnlyCanvas = (c) => {
  c.nodes = c.nodes.filter((n) => n.id !== 'db'); c.edges = c.edges.filter((e) => e.from !== 'db' && e.to !== 'db')
  c.edges.push({ from: 'u1', to: 'sc' }, { from: 'u2', to: 'sc' })
}

// the Python-variable mistake: the scores are a dict inside the service, which runs as two copies, and each copy has its own
const MEMORY_SERVICE = `from katta import now, UserError

SCORES = {}


def get_score(match_id):
    row = SCORES.get(match_id)
    if row is None:
        raise UserError("not_found")
    return row


def update_score(match_id, score):
    SCORES[match_id] = {"match_id": match_id, "score": score, "updated_at": now()}
    return SCORES[match_id]
`
// the canvas of that design: one service takes every call, and the store and the cache nobody uses are gone
const memoryCanvas = (c) => {
  const gone = new Set(['u1', 'u2', 'db', 'sc'])
  c.nodes = c.nodes.filter((n) => !gone.has(n.id))
  c.edges = c.edges.filter((e) => !gone.has(e.from) && !gone.has(e.to))
}

// the first-score-wins mistake: an update to a match that already has a score is taken as done, so the score never moves on
const FIRST_WINS_SCORER = swap(SCORER_SERVICE, `    try:
        # the first score of a match is an insert, the common case after that is the update below; a try and no read first, so the usual update is one write
        scores.insert(row)
    except DuplicateKeyError:
        # a later score replaces the old one in the same row and carries its own time, so a score always says when it was set
        scores.update(match_id, score=score, updated_at=row["updated_at"])
    return row
`, `    held = scores.get(match_id)
    if held is not None:
        # the match already has a score: this design takes that as the answer, so every ball after the first is lost
        return held
    scores.insert(row)
    return row
`)

// the time-of-the-read mistake: the score is stamped with the moment it is read, so it always looks fresh however old it is
const STAMPED_AT_READ_SERVICE = swap(SCORE_SERVICE, '"updated_at": row["updated_at"]}', '"updated_at": now()}').replace('from katta import db, cache, UserError', 'from katta import db, cache, now, UserError')

// the remembered-miss mistake: a read of a match with no score is cached too, so the first score cannot show until the cached "nothing" expires
const REMEMBERED_MISS_SERVICE = `from katta import db, cache, UserError


def get_score(match_id):
    scores = cache("score_cache")
    row = scores.get(match_id)
    if row is None:
        row = db("scores_db").Scores.get(match_id)
        if row is None:
            # "no score yet" is kept for a minute, as an answer like any other
            scores.set(match_id, {"missing": True}, ttl=60)
            raise UserError("not_found")
        scores.set(match_id, row)
    elif row.get("missing"):
        raise UserError("not_found")
    return {"match_id": row["match_id"], "score": row["score"], "updated_at": row["updated_at"]}
`

// the one-key mistake: every match is kept under the same cache key, so the first score read is shown for every match
const ONE_KEY_SERVICE = swap(swap(SCORE_SERVICE, 'scores.get(match_id)', 'scores.get("score")'), 'scores.set(match_id, row)', 'scores.set("score", row)')

// the stale-time mistake: an update changes the score and leaves the time of the first one, so a score says it is older than it is
const OLD_TIME_SCORER = swap(SCORER_SERVICE, 'scores.update(match_id, score=score, updated_at=row["updated_at"])', 'scores.update(match_id, score=score)')

// Each wrong design is the reference with one mistake. expect is the verdict and, for a failed correctness test, the id of the test that must be named.
// atCaps: the design must still fail when every setting is raised to the judge file's caps (it is wrong by design, not by size)
const WRONG = [
  {
    id: 'minute-ttl',
    why: 'the cache keeps a score for a minute, so fans watch a match that is a minute behind; the page allows 5 seconds',
    files: { 'score_cache.py': cacheWith('ttl_seconds=2', 'ttl_seconds=60') },
    expect: { verdict: 'Wrong Answer', test: 'a-score-is-at-most-5-seconds-old' },
  },
  {
    id: 'no-cache',
    why: 'every score read goes to the store: about 12,500 reads a second at the last over, more than the one shard and its replica the caps allow can answer',
    files: { 'score_service.py': NO_CACHE_SERVICE, 'score_cache.py': null },
    canvas: noCache,
    expect: { verdict: "Doesn't Scale", test: 'peak' },
    atCaps: true,
  },
  {
    id: 'thin-origin',
    why: 'too few score servers: twelve in each zone answer 12,000 reads a second, and the last over sends 12,499',
    canvas: (c) => { node1(c, 'r1').props = { instances: 12 }; node1(c, 'r2').props = { instances: 12 } },
    expect: { verdict: "Doesn't Scale", test: 'peak' },
  },
  {
    id: 'misses-read-the-primary-only',
    why: 'the replica is not read from, so when the cache restarts every score read that misses lands on the primary alone, which answers 5,000 reads a second',
    canvas: (c) => { node1(c, 'db').props = { shards: 1, replicas: 1, readFromReplicas: false } },
    expect: { verdict: 'Not Fault Tolerant', test: 'the-cache-restarts' },
  },
  {
    id: 'one-database-no-replica',
    why: 'a store with no replica is a single point of failure for every score and every update',
    canvas: (c) => { node1(c, 'db').props = { shards: 1, replicas: 0 } },
    expect: { verdict: 'Not Fault Tolerant', test: 'one-down' },
  },
  {
    id: 'one-cache-node',
    why: 'a single cache node is a single point of failure: when it is lost no score has a path through the cache, and every read arrives at the store at once',
    canvas: (c) => { node1(c, 'sc').props = { nodes: 1 } },
    expect: { verdict: 'Not Fault Tolerant', test: 'one-down' },
  },
  {
    id: 'all-servers-in-one-zone',
    why: 'every server sits in zone A, so when that zone is lost nothing can be read or updated, though the store behind them is fine',
    canvas: (c) => { for (const id of ['r2', 'u2']) node1(c, id).parent = 'za' },
    expect: { verdict: 'Not Fault Tolerant', test: 'zone-down' },
  },
  {
    id: 'later-scores-are-dropped',
    why: 'a match that already has a score ignores the next update, so the fans watch the first score of the innings for ever',
    files: { 'scorer_service.py': FIRST_WINS_SCORER },
    expect: { verdict: 'Wrong Answer', test: 'a-new-score-replaces-the-old' },
  },
  {
    id: 'one-cache-key-for-every-match',
    why: 'the cache is keyed by nothing but "score", so the match read first is shown for every match',
    files: { 'score_service.py': ONE_KEY_SERVICE },
    expect: { verdict: 'Wrong Answer', test: 'matches-keep-their-own-scores' },
  },
  {
    id: 'stamped-with-the-time-of-the-read',
    why: 'a score says it was updated when it was read, so an old score looks fresh',
    files: { 'score_service.py': STAMPED_AT_READ_SERVICE },
    expect: { verdict: 'Wrong Answer', test: 'the-score-says-when-it-was-updated' },
  },
  {
    id: 'a-missing-score-is-remembered',
    why: 'a read that finds no score is cached for a minute, so the first score of a match does not show for a minute',
    files: { 'score_service.py': REMEMBERED_MISS_SERVICE },
    expect: { verdict: 'Wrong Answer', test: 'a-first-score-shows-within-5-seconds' },
  },
  {
    id: 'an-update-keeps-the-old-time',
    why: 'an update changes the score and not its time, so a score says it is as old as the first one of the match',
    files: { 'scorer_service.py': OLD_TIME_SCORER },
    expect: { verdict: 'Wrong Answer', test: 'the-time-moves-with-each-update' },
  },
  {
    id: 'scores-only-in-the-cache',
    why: 'the cache is used as the database, so every score is gone when it is emptied and the match has no score',
    files: { 'score_service.py': CACHE_ONLY_SERVICE, 'scorer_service.py': CACHE_ONLY_SCORER, 'scores_db.py': null },
    canvas: cacheOnlyCanvas,
    expect: { verdict: 'Wrong Answer', test: 'a-score-survives-the-cache-being-emptied' },
  },
  {
    id: 'scores-kept-in-a-python-variable',
    why: 'the scores are a dict inside the service, which runs as two copies: an update that reaches one copy is not seen by the other',
    files: { 'score_service.py': MEMORY_SERVICE, 'scorer_service.py': null, 'scores_db.py': null, 'score_cache.py': null },
    canvas: memoryCanvas,
    expect: { verdict: 'Wrong Answer', test: 'an-update-shows-the-score' },
  },
  {
    id: 'missing-cache-wiring',
    why: 'the score service reads the cache but the canvas has no arrow to it',
    canvas: (c) => { dropEdge(c, 'r1', 'sc'); dropEdge(c, 'r2', 'sc') },
    expect: { verdict: 'Wiring Error' },
  },
]

// hidden tests no wrong design above is stopped by, each with the reason (the calibration test checks this list is exact)
const UNGUARDED = {}

// the kinds of generic test (JUDGE.md 8.9) no wrong design above is stopped by, each with the reason; same exactness check as UNGUARDED
const UNGUARDED_GENERIC = {
  restart: 'only a design whose state lives in the service itself loses a score at a restart, and two copies already fail it on the very first scenario (an update that reaches one copy is not seen by the other)',
  cacheFlush: 'only a design that keeps the scores in the cache loses them when it is emptied, and the problem\'s own hidden test a-score-survives-the-cache-being-emptied is written for exactly that and runs before the generic one',
  retry: 'an update sets one row to the score it is given, so a repeat is the same row and the only ways to break it are to refuse a repeat or to add to the old score; refusing an update for a match that has a score already fails the visible a-new-score-replaces-the-old, which runs before the derived tests',
}

module.exports = { UNGUARDED, UNGUARDED_GENERIC, slug: SLUG, lookup, canvas, files, SOURCES, WRONG, startingFiles: (judge) => templateFiles(judge, files(), (name) => KINDS[name]), swap, node: node1 }
