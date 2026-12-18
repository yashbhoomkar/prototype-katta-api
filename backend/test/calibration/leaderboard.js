// Calibration designs for content/judges/leaderboard.json (JUDGE.md 8.4): a reference design, the starting design and wrong designs
// Why this file exists: same as orderStatus.js; the judge file's tests and caps are measured against real designs, so a known-right design is Accepted and
// each known mistake gets exactly its verdict and test. It is test code: nothing here is served to readers.
const path = require('path')
const { loadComponents } = require('../../services/componentStore')
const { templateFiles } = require('./kit')

const lookup = loadComponents(path.join(__dirname, '..', '..', '..', 'content', 'components.json')).lookup
const SLUG = 'leaderboard'

const node = (id, component, extra = {}) => ({ id, component, pos: [0, 0, 0], ...extra })

// The reference canvas: two zones, each with servers for the top list (reads) and for score submits (writes), one SQL database (three shards so the busiest
// minute's 1,200 writes a second fit, one replica that serves the list's misses) and one two-node cache of the lists outside the zones, so every part on a
// request path survives losing one unit or one whole zone (JUDGE.md 5.5). Reads are 20 x the submits, so the two are separate services that grow separately.
const canvas = () => ({
  v: 1,
  nodes: [
    node('viewer', 'client', { app: 'viewer_app' }),
    node('player', 'client', { app: 'player_app' }),
    node('lb', 'load-balancer'),
    node('t1', 'server', { file: 'top_service.py', parent: 'za', props: { instances: 36 } }),
    node('t2', 'server', { file: 'top_service.py', parent: 'zb', props: { instances: 36 } }),
    node('s1', 'server', { file: 'score_service.py', parent: 'za', props: { instances: 4 } }),
    node('s2', 'server', { file: 'score_service.py', parent: 'zb', props: { instances: 4 } }),
    node('db', 'sql-database', { file: 'scores_db.py', props: { shards: 3, replicas: 1 } }),
    node('tc', 'cache', { file: 'top_cache.py', props: { nodes: 2 } }),
  ],
  groups: [
    { id: 'za', kind: 'zone', label: 'Zone A', pos: [0, 0, 0], size: [1, 1] },
    { id: 'zb', kind: 'zone', label: 'Zone B', pos: [0, 0, 0], size: [1, 1] },
  ],
  edges: [
    ['viewer', 'lb'], ['player', 'lb'], ['lb', 't1'], ['lb', 't2'], ['lb', 's1'], ['lb', 's2'],
    ['t1', 'tc'], ['t2', 'tc'], ['t1', 'db'], ['t2', 'db'], ['s1', 'db'], ['s2', 'db'],
  ].map(([from, to]) => ({ from, to })),
})

// the list side: the hot path. One cache lookup; on a miss the rows of the game are read by the index, ranked and cut to the top 100, and the list is cached
const TOP_SERVICE = `from katta import db, cache

TOP = 100  # the page's list: the 100 best players of a game


def get_top(game_id):
    lists = cache("top_cache")
    top = lists.get(game_id)
    if top is None:
        # a miss: the one store read of a list, by index(game_id); an unscored game gets an empty list, which is cached like any other
        rows = db("scores_db").Scores.find(game_id=game_id)
        # highest score first, and the lower player id first on equal scores, so the same scores always give the same list
        ranked = sorted(rows, key=lambda r: (-r["score"], r["player_id"]))[:TOP]
        top = {"game_id": game_id, "entries": [{"player_id": r["player_id"], "score": r["score"]} for r in ranked]}
        # no clearing on a submit: the cache's 4 seconds are the page's 5 seconds less the second a replica may be behind
        lists.set(game_id, top)
    return top
`

// the submit side: one row a player, so a new score replaces the old and a player who starts another game moves to its list; the lists are not touched
const SCORE_SERVICE = `from katta import db


def submit_score(player_id, game_id, score):
    scores = db("scores_db").Scores
    if scores.get(player_id) is None:
        scores.insert({"player_id": player_id, "game_id": game_id, "score": score})
    else:
        # the same row whatever game it was in, so the player leaves the old game's list within the cache's seconds
        scores.update(player_id, game_id=game_id, score=score)
    return {"player_id": player_id, "game_id": game_id, "score": score}
`

const SCHEMA = `from katta import Table, key, index


class Scores(Table):
    # the player is the key: a score is one lookup by it and a player has one score at a time
    player_id: str = key()
    # the top list is read by game, so the game is indexed: without it every list that misses reads every score (a full scan costs 100 reads)
    game_id: str = index()
    score: int
`

const SOURCES = {
  'top_service.py': TOP_SERVICE,
  'score_service.py': SCORE_SERVICE,
  'scores_db.py': SCHEMA,
  // 1,000 lists is every game running at once; 4 seconds is the page's 5 less a second for a replica that is behind, and the full hit ratio is earned from 4 s up
  'top_cache.py': 'from katta import Cache\n\n# 1,000 games running at once, so 1,000 lists; 4 seconds is the page\'s 5 less a second of replica lag\ncache = Cache(ttl_seconds=4, eviction="lru", max_items=1_000)\n',
}

// which template each file starts as (its part decides, JUDGE.md 3)
const KINDS = { 'top_service.py': 'service', 'score_service.py': 'service', 'scores_db.py': 'schema', 'top_cache.py': 'cache' }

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
const cacheWith = (from, to) => swap(SOURCES['top_cache.py'], from, to)

// the no-cache mistake: every list is built from the store; the arrows to the cache go with it so the design has no dangling part
const noCache = (c) => { c.nodes = c.nodes.filter((n) => n.id !== 'tc'); c.edges = c.edges.filter((e) => e.to !== 'tc') }
const NO_CACHE_TOP = `from katta import db

TOP = 100


def get_top(game_id):
    rows = db("scores_db").Scores.find(game_id=game_id)
    ranked = sorted(rows, key=lambda r: (-r["score"], r["player_id"]))[:TOP]
    return {"game_id": game_id, "entries": [{"player_id": r["player_id"], "score": r["score"]} for r in ranked]}
`

// the cache-as-the-database mistake: the scores and the members of each game live only in the cache, so an emptied cache forgets every score
const CACHE_ONLY_TOP = `from katta import cache

TOP = 100


def get_top(game_id):
    store = cache("top_cache")
    rows = [store.get("player:" + p) for p in (store.get("game:" + game_id) or [])]
    ranked = sorted([r for r in rows if r is not None], key=lambda r: (-r["score"], r["player_id"]))[:TOP]
    return {"game_id": game_id, "entries": [{"player_id": r["player_id"], "score": r["score"]} for r in ranked]}
`
const CACHE_ONLY_SCORE = `from katta import cache

FOR_EVER = 10_000_000  # seconds: long enough that nothing expires inside a test


def submit_score(player_id, game_id, score):
    store = cache("top_cache")
    old = store.get("player:" + player_id)
    if old is not None and old["game_id"] != game_id:
        left = [p for p in (store.get("game:" + old["game_id"]) or []) if p != player_id]
        store.set("game:" + old["game_id"], left, ttl=FOR_EVER)
    members = store.get("game:" + game_id) or []
    if player_id not in members:
        members.append(player_id)
    store.set("game:" + game_id, members, ttl=FOR_EVER)
    store.set("player:" + player_id, {"player_id": player_id, "game_id": game_id, "score": score}, ttl=FOR_EVER)
    return {"player_id": player_id, "game_id": game_id, "score": score}
`
const cacheOnlyCanvas = (c) => { c.nodes = c.nodes.filter((n) => n.id !== 'db'); c.edges = c.edges.filter((e) => e.from !== 'db' && e.to !== 'db'); c.edges.push({ from: 's1', to: 'tc' }, { from: 's2', to: 'tc' }) }

// the Python-variable mistake: the scores are a dict inside the service, which runs as two copies, and each copy has its own
const MEMORY_SERVICE = `TOP = 100
SCORES = {}


def get_top(game_id):
    rows = [{"player_id": p, "score": s} for p, (g, s) in SCORES.items() if g == game_id]
    return {"game_id": game_id, "entries": sorted(rows, key=lambda r: (-r["score"], r["player_id"]))[:TOP]}


def submit_score(player_id, game_id, score):
    SCORES[player_id] = (game_id, score)
    return {"player_id": player_id, "game_id": game_id, "score": score}
`
// the canvas of that design: the score servers are gone (the list servers take submits too) and so are the store and the cache nobody uses
const memoryCanvas = (c) => {
  const gone = new Set(['s1', 's2', 'db', 'tc'])
  c.nodes = c.nodes.filter((n) => !gone.has(n.id))
  c.edges = c.edges.filter((e) => !gone.has(e.from) && !gone.has(e.to))
}

// the mistake of keeping one row for each player and game: a player who starts another game leaves the old row behind, still in the old game's list
const COMPOSITE_SCHEMA = `from katta import Table, key, index


class Scores(Table):
    id: str = key()
    player_id: str
    game_id: str = index()
    score: int
`
const COMPOSITE_SCORE = `from katta import db


def submit_score(player_id, game_id, score):
    scores = db("scores_db").Scores
    row_id = player_id + ":" + game_id
    if scores.get(row_id) is None:
        scores.insert({"id": row_id, "player_id": player_id, "game_id": game_id, "score": score})
    else:
        scores.update(row_id, score=score)
    return {"player_id": player_id, "game_id": game_id, "score": score}
`

// Each wrong design is the reference with one mistake. expect is the verdict and, for a failed correctness test, the id of the test that must be named.
// atCaps: the design must still fail when every setting is raised to the judge file's caps (it is wrong by design, not by size)
const WRONG = [
  {
    id: 'no-index',
    why: 'the list is looked up by game_id and the table has no index on it: every list that misses reads every score, a hundred times the cost of an indexed read, and at the busiest minute there are enough misses to overload the store',
    files: { 'scores_db.py': swap(SCHEMA, 'game_id: str = index()', 'game_id: str') },
    expect: { verdict: "Doesn't Scale", test: 'rush-hour' },
    atCaps: true,
  },
  {
    id: 'minute-ttl',
    why: 'the cache keeps a list for a minute, so a list shows scores up to 60 seconds old while the page allows 5',
    files: { 'top_cache.py': cacheWith('ttl_seconds=4', 'ttl_seconds=60') },
    expect: { verdict: 'Wrong Answer', test: 'a-list-is-at-most-5-seconds-old' },
  },
  {
    id: 'one-shard',
    why: 'one primary takes 1,000 writes a second and the busiest minute submits 1,200',
    canvas: (c) => { node1(c, 'db').props = { shards: 1, replicas: 1 } },
    expect: { verdict: "Doesn't Scale", test: 'rush-hour' },
  },
  {
    id: 'no-cache',
    why: 'every list is built from the store: at the busiest minute that is 24,000 reads a second, more than the shards the caps allow can answer on top of 1,200 writes',
    files: { 'top_service.py': NO_CACHE_TOP, 'top_cache.py': null },
    canvas: noCache,
    expect: { verdict: "Doesn't Scale", test: 'rush-hour' },
    atCaps: true,
  },
  {
    id: 'one-database-no-replica',
    why: 'a store with no replica is a single point of failure for every list and every score',
    canvas: (c) => { node1(c, 'db').props = { shards: 3, replicas: 0 } },
    expect: { verdict: 'Not Fault Tolerant', test: 'one-down' },
  },
  {
    id: 'misses-read-the-primary-only',
    why: 'the replica is not read from, so when the cache restarts every list is rebuilt from the primaries alone',
    canvas: (c) => { node1(c, 'db').props = { shards: 3, replicas: 1, readFromReplicas: false } },
    expect: { verdict: 'Not Fault Tolerant', test: 'the-cache-restarts' },
  },
  {
    id: 'one-cache-node',
    why: 'a single cache node is a single point of failure: when it is lost no list has a path through the cache, and every read arrives at the store at once',
    canvas: (c) => { node1(c, 'tc').props = { nodes: 1 } },
    expect: { verdict: 'Not Fault Tolerant', test: 'one-down' },
  },
  {
    id: 'scores-only-in-the-cache',
    why: 'the cache is used as the database, so every score is gone when the cache is emptied',
    files: { 'top_service.py': CACHE_ONLY_TOP, 'score_service.py': CACHE_ONLY_SCORE, 'scores_db.py': null },
    canvas: cacheOnlyCanvas,
    expect: { verdict: 'Wrong Answer', test: 'a-list-survives-the-cache-being-emptied' },
  },
  {
    id: 'scores-kept-in-a-python-variable',
    why: 'the scores are a dict inside the service, which runs as two copies (one in each zone): a score submitted to one copy is not seen by a list built on the other',
    files: { 'top_service.py': MEMORY_SERVICE, 'score_service.py': null, 'scores_db.py': null, 'top_cache.py': null },
    canvas: memoryCanvas,
    expect: { verdict: 'Wrong Answer', test: 'a-score-shows-in-the-top-list' },
  },
  {
    id: 'scores-add-up',
    why: 'a submitted score is added to the player\'s old one, so the list shows 130 for a player whose new score is 80',
    files: { 'score_service.py': swap(SCORE_SERVICE, 'scores.update(player_id, game_id=game_id, score=score)', 'scores.update(player_id, game_id=game_id, score=scores.get(player_id)["score"] + score)') },
    expect: { verdict: 'Wrong Answer', test: 'a-new-score-replaces-the-old' },
  },
  {
    id: 'lowest-score-first',
    why: 'the list is sorted the wrong way round, so it starts with the worst player and its first 100 are the 100 lowest scores',
    files: { 'top_service.py': swap(TOP_SERVICE, 'key=lambda r: (-r["score"], r["player_id"])', 'key=lambda r: (r["score"], r["player_id"])') },
    expect: { verdict: 'Wrong Answer', test: 'the-highest-score-comes-first' },
  },
  {
    id: 'equal-scores-in-arrival-order',
    why: 'players with equal scores are listed in the order they arrived, not by player id, so the same scores can give different lists',
    files: { 'top_service.py': swap(TOP_SERVICE, 'key=lambda r: (-r["score"], r["player_id"])', 'key=lambda r: -r["score"]') },
    expect: { verdict: 'Wrong Answer', test: 'the-highest-score-comes-first' },
  },
  {
    id: 'the-whole-game-is-listed',
    why: 'the list is not cut to the top 100, so a game of a thousand players returns a thousand entries',
    files: { 'top_service.py': swap(TOP_SERVICE, '[:TOP]', '') },
    expect: { verdict: 'Wrong Answer', test: 'only-the-top-100-are-listed' },
  },
  {
    id: 'a-row-for-each-player-and-game',
    why: 'a score is kept under the player and the game, so a player who starts another game is still in the first game\'s list with the old score',
    files: { 'scores_db.py': COMPOSITE_SCHEMA, 'score_service.py': COMPOSITE_SCORE },
    expect: { verdict: 'Wrong Answer', test: 'a-player-who-moves-to-another-game-leaves-the-old-list' },
  },
  {
    id: 'tight-servers',
    why: 'twenty-seven list servers in each zone run 89 % busy at the busiest minute, so the slowest lists wait longer than the 120 ms the page allows',
    canvas: (c) => { node1(c, 't1').props = { instances: 27 }; node1(c, 't2').props = { instances: 27 } },
    expect: { verdict: "Doesn't Scale", test: 'rush-hour' },
  },
  {
    id: 'all-servers-in-one-zone',
    why: 'every server sits in zone A, so when that zone is lost no list or score can be served, though the store behind them is fine',
    canvas: (c) => { for (const id of ['t2', 's2']) node1(c, id).parent = 'za' },
    expect: { verdict: 'Not Fault Tolerant', test: 'zone-down' },
  },
  {
    id: 'missing-cache-wiring',
    why: 'the list service reads the cache but the canvas has no arrow to it',
    canvas: (c) => { dropEdge(c, 't1', 'tc'); dropEdge(c, 't2', 'tc') },
    expect: { verdict: 'Wiring Error' },
  },
]

// hidden tests no wrong design above is stopped by, each with the reason (the calibration test checks this list is exact)
const UNGUARDED = {}

// the kinds of generic test (JUDGE.md 8.9) no wrong design above is stopped by, each with the reason; same exactness check as UNGUARDED
const UNGUARDED_GENERIC = {
  restart: 'only a design whose state lives in the service itself loses a score at a restart, and two copies already fail it on the very first scenario (a score submitted to one copy is not seen by a list built on the other)',
  cacheFlush: 'only a design that keeps the scores in the cache loses them when it is emptied, and the problem\'s own hidden test a-list-survives-the-cache-being-emptied is written for exactly that and runs before the generic one',
  retry: 'a submit sets the player\'s score, so a repeat is the same set and nothing remains to break but adding scores up, which the visible test a-new-score-replaces-the-old already fails and runs before the derived ones',
}

module.exports = { UNGUARDED, UNGUARDED_GENERIC, slug: SLUG, lookup, canvas, files, SOURCES, WRONG, startingFiles: (judge) => templateFiles(judge, files(), (name) => KINDS[name]), swap, node: node1 }
