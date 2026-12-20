// Calibration designs for content/judges/leaderboard.json (JUDGE.md 8.4): a reference design, the starting design and wrong designs
// Why this file exists: same as orderStatus.js; the judge file's tests and caps are measured against real designs, so a known-right design is Accepted and
// each known mistake gets exactly its verdict and test. The wrong designs are test code, never served; the reference is the one design that is (content/solutions).
const path = require('path')
const { loadComponents } = require('../../services/componentStore')
const { templateFiles, loadSolution } = require('./kit')

const lookup = loadComponents(path.join(__dirname, '..', '..', '..', 'content', 'components.json')).lookup
const SLUG = 'leaderboard'

const node = (id, component, extra = {}) => ({ id, component, pos: [0, 0, 0], ...extra })

// The reference design (canvas and files) is content, content/solutions/<slug>.json, because readers are shown it once they are signed in
// Why it is read from there and not written here: one source means CI keeps proving that the design readers are served is Accepted, and the wrong designs
// below are made from the very text readers see, so the two can never drift apart
const SOLUTION = loadSolution(SLUG)
const canvas = () => structuredClone(SOLUTION.canvas)
const SOURCES = SOLUTION.files.files

// the list side: the hot path. One cache lookup; on a miss the rows of the game are read by the index, ranked and cut to the top 100, and the list is cached
const TOP_SERVICE = SOURCES['top_service.py']

// the submit side: one row a player, so a new score replaces the old and a player who starts another game moves to its list; the lists are not touched
const SCORE_SERVICE = SOURCES['score_service.py']

const SCHEMA = SOURCES['scores_db.py']

// the reference's check of a score and the guards of its list read, cut out of its own text so a wrong design removes exactly one of them
// Why they are sliced and not retyped: if the reference's wording changes, these still match it, or swap() fails loudly here and not quietly in a verdict
const SCORE_CHECK = SCORE_SERVICE.slice(SCORE_SERVICE.indexOf('    # checked before'), SCORE_SERVICE.indexOf('    scores = db('))
const READ_GUARD = '    try:\n        top = lists.get(game_id)\n    except (Unavailable, Timeout):\n        # the cache is only a shortcut: when it does not answer, the database still has every score, so this read goes on as a miss\n        top = None\n'
const FILL_GUARD = '        try:\n            # no clearing on a submit: the cache\'s 4 seconds are the page\'s 5 seconds less the second a replica may be behind\n            lists.set(game_id, top)\n        except (Unavailable, Timeout):\n            # the viewer is served all the same; the next read tries to keep the list again\n            pass\n'
// the short form of the check, for the wrong designs that write their own whole submit and still must refuse a negative score (so the visible tests never stop them first)
const SHORT_CHECK = '    # a score below zero is refused first, as the page says, so this design fails only for its own mistake\n    if score < 0:\n        raise UserError("invalid_score")\n'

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
const CACHE_ONLY_SCORE = `from katta import cache, UserError

FOR_EVER = 10_000_000  # seconds: long enough that nothing expires inside a test

def submit_score(player_id, game_id, score):
${SHORT_CHECK}    store = cache("top_cache")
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
const MEMORY_SERVICE = `from katta import UserError

TOP = 100
SCORES = {}

def get_top(game_id):
    rows = [{"player_id": p, "score": s} for p, (g, s) in SCORES.items() if g == game_id]
    return {"game_id": game_id, "entries": sorted(rows, key=lambda r: (-r["score"], r["player_id"]))[:TOP]}

def submit_score(player_id, game_id, score):
${SHORT_CHECK}    SCORES[player_id] = (game_id, score)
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
const COMPOSITE_SCORE = `from katta import db, UserError

def submit_score(player_id, game_id, score):
${SHORT_CHECK}    scores = db("scores_db").Scores
    row_id = player_id + ":" + game_id
    if scores.get(row_id) is None:
        scores.insert({"id": row_id, "player_id": player_id, "game_id": game_id, "score": score})
    else:
        scores.update(row_id, score=score)
    return {"player_id": player_id, "game_id": game_id, "score": score}
`


// ---------- correct designs that differ from the reference (JUDGE.md 8.4)

// (b) the submit also clears the lists it changed: the cached list of the game the score is in and, for a player who moved, of the game they left
const CLEARING_SCORE = `from katta import db, cache, UserError, Unavailable, Timeout


def submit_score(player_id, game_id, score):
    # refused before anything is read or written, so a refused score leaves the player where they were (zero is a score)
    if score < 0:
        raise UserError("invalid_score")
    scores = db("scores_db").Scores
    old = scores.get(player_id)
    if old is None:
        scores.insert({"player_id": player_id, "game_id": game_id, "score": score})
    else:
        scores.update(player_id, game_id=game_id, score=score)
    # the lists this score changes: the game's own and, for a player who moved, the one they left (a set, so a score in the same game clears one list)
    changed = {game_id} | ({old["game_id"]} if old is not None else set())
    lists = cache("top_cache")
    for game in changed:
        try:
            lists.delete(game)
        except (Unavailable, Timeout):
            # the score is safe in the database, so a cache that does not answer must not fail the submit; the list's 4 seconds still bound how long the old one shows
            pass
    return {"player_id": player_id, "game_id": game_id, "score": score}
`
// the canvas of (b): the same design, with an arrow from each score server to the cache it clears
const clearingCanvas = (c) => { c.edges.push({ from: 's1', to: 'tc' }, { from: 's2', to: 'tc' }) }

// (c) one kind of server for both endpoints, written as folders with a helper file; the best 100 are taken with a heap, not a full sort
const BOARD_RULES = `import heapq

TOP = 100  # the page's list: the 100 best players of a game


def check_score(score):
    # one place for the rule of a score, so no route can forget it (zero is a score; only below zero is refused)
    return score >= 0


def best_hundred(rows):
    # a heap of the best 100 reads each row once and keeps 100 of them, where a full sort orders every score of a game that may have thousands
    # the key is the page's order: highest score first, the lower player id first on equal scores, so the same scores always give the same list
    return heapq.nsmallest(TOP, rows, key=lambda r: (-r["score"], r["player_id"]))
`
const BOARD_ROUTES = `from katta import db, cache, app, HTTPException, Unavailable, Timeout
from .rules import check_score, best_hundred


@app.post("/games/{game_id}/scores")
def submit(game_id, player_id, score):
    if not check_score(score):
        # 400 as the contract lists, before anything is written
        raise HTTPException(400, "invalid_score")
    scores = db("scores_db").Scores
    if scores.get(player_id) is None:
        scores.insert({"player_id": player_id, "game_id": game_id, "score": score})
    else:
        scores.update(player_id, game_id=game_id, score=score)
    return {"player_id": player_id, "game_id": game_id, "score": score}


@app.get("/games/{game_id}/top")
def top(game_id):
    lists = cache("top_cache")
    try:
        found = lists.get(game_id)
    except (Unavailable, Timeout):
        # the cache is a shortcut: when it does not answer, the list is built from the database as a miss
        found = None
    if found is None:
        rows = db("scores_db").Scores.find(game_id=game_id)
        found = {"game_id": game_id, "entries": [{"player_id": r["player_id"], "score": r["score"]} for r in best_hundred(rows)]}
        try:
            lists.set(game_id, found)
        except (Unavailable, Timeout):
            # the viewer is served all the same; the next read tries to keep the list again
            pass
    return found
`
// the canvas of (c): the same load balancer, zones, store and cache, with one kind of server in each zone
// 40 + 40 (the caps' 60): the same servers take the 36 list servers' reads and the 4 score servers' writes of the reference, in each zone
const boardCanvas = (c) => {
  const keep = new Set(['viewer', 'player', 'lb', 'db', 'tc'])
  c.nodes = c.nodes.filter((n) => keep.has(n.id))
  node1(c, 'db').file = 'scores_db/tables.py'
  node1(c, 'tc').file = 'top_cache/cache.py'
  c.nodes.push(node('b1', 'server', { pos: [20, 0, 4], parent: 'za', props: { instances: 40 }, file: 'board_server/routes.py' }), node('b2', 'server', { pos: [20, 0, 20], parent: 'zb', props: { instances: 40 }, file: 'board_server/routes.py' }))
  c.edges = c.edges.filter((e) => keep.has(e.from) && keep.has(e.to))
  for (const s of ['b1', 'b2']) c.edges.push({ from: 'lb', to: s }, { from: s, to: 'tc' }, { from: s, to: 'db' })
}

// Designs that must be Accepted with every test passed, and with no hint but the ones an entry names (the judge never forces one answer).
// Each file list is the change from the reference: files given are replaced or added, null removes one. The correct-designs test runs each one the way it runs the reference.
const CORRECT = [
  {
    id: 'reference',
    why: 'the reference: a table keyed by the player with an index on the game, a list rebuilt from the index on a miss and kept for 4 seconds, two kinds of server, and a cache that is only a shortcut',
    files: {},
  },
  {
    id: 'submit-clears-the-lists',
    why: 'a score that is accepted also clears the cached list of its game (and of the game a player left), so the player sees it at once; the cache\'s 4 seconds stay as the bound, and a cache that does not answer never fails a submit',
    files: { 'score_service.py': CLEARING_SCORE },
    canvas: clearingCanvas,
  },
  {
    id: 'one-server-heap-in-folders',
    why: 'one kind of server for both endpoints, written as folders with a helper file, and the best 100 taken with a heap and not a full sort; the rules are the reference\'s',
    files: { 'top_service.py': null, 'score_service.py': null, 'scores_db.py': null, 'top_cache.py': null, 'board_server/routes.py': BOARD_ROUTES, 'board_server/rules.py': BOARD_RULES, 'scores_db/tables.py': SOURCES['scores_db.py'], 'top_cache/cache.py': SOURCES['top_cache.py'] },
    canvas: boardCanvas,
    // advice, not a verdict: the judge notes that one server carries both a hot read and a rare write, which is the design's own choice
    hints: ['split_candidate'],
  },
]

// ---------- wrong designs added with the endpoints

// a submit that answers a score below zero with the wrong status (422, not the 400 the contract lists): written as a route, so its status is its own to choose
const WRONG_STATUS_SCORE = `from katta import db, app, HTTPException


@app.post("/games/{game_id}/scores")
def submit(game_id, player_id, score):
    if score < 0:
        # 422 is "I understood but cannot process it"; the contract says 400, "a bad request", and a client may treat the two differently
        raise HTTPException(422, "invalid_score")
    scores = db("scores_db").Scores
    if scores.get(player_id) is None:
        scores.insert({"player_id": player_id, "game_id": game_id, "score": score})
    else:
        scores.update(player_id, game_id=game_id, score=score)
    return {"player_id": player_id, "game_id": game_id, "score": score}
`
// a submit that writes first and checks afterwards: the refused score is already kept when the error is raised
const CHECK_AFTER_WRITE_SCORE = `from katta import db, UserError


def submit_score(player_id, game_id, score):
    scores = db("scores_db").Scores
    if scores.get(player_id) is None:
        scores.insert({"player_id": player_id, "game_id": game_id, "score": score})
    else:
        scores.update(player_id, game_id=game_id, score=score)
    # too late: the row is already changed, so a refused score still moves the player and shows in a list
    if score < 0:
        raise UserError("invalid_score")
    return {"player_id": player_id, "game_id": game_id, "score": score}
`
// the same submit as CLEARING_SCORE, but the cache's failure is not expected: the score is stored and then the submit ends in an error
const CLEARING_NOT_CAUGHT_SCORE = swap(swap(CLEARING_SCORE, '        try:\n            lists.delete(game)\n        except (Unavailable, Timeout):\n            # the score is safe in the database, so a cache that does not answer must not fail the submit; the list\'s 4 seconds still bound how long the old one shows\n            pass\n', '        lists.delete(game)\n'), 'from katta import db, cache, UserError, Unavailable, Timeout', 'from katta import db, cache, UserError')
// a list that is an error for a game nobody has scored in, where the page says it is an empty list
const UNKNOWN_GAME_TOP = swap(swap(TOP_SERVICE, 'from katta import db, cache, Unavailable, Timeout\n', 'from katta import db, cache, UserError, Unavailable, Timeout\n'), '        ranked = sorted(', '        if not rows:\n            # a game with no scores is not "not found": the page promises an empty list (a match that has just begun is opened by every player)\n            raise UserError("not_found")\n        ranked = sorted(')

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
    // with no database to fall back on, the scores are lost as soon as the cache does not answer: the visible cache-timeout test stops it before the hidden test of an emptied cache runs
    expect: { verdict: 'Runtime Error', test: 'list-while-the-cache-times-out' },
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
    id: 'negative-score-accepted',
    why: 'the submit never checks the score, so a score below zero is kept and answered as if it were fine',
    files: { 'score_service.py': swap(SCORE_SERVICE, SCORE_CHECK, '') },
    expect: { verdict: 'Wrong Answer', test: 'a-negative-score-is-refused' },
  },
  {
    id: 'invalid-score-answered-with-422',
    why: 'the score is checked, but the answer carries the status 422 and not the 400 the contract lists, so a client cannot tell it from any other bad request',
    files: { 'score_service.py': WRONG_STATUS_SCORE },
    expect: { verdict: 'Wrong Answer', test: 'a-negative-score-is-refused' },
  },
  {
    id: 'zero-refused',
    why: 'the check is "not above zero" and not "below zero", so a score of zero, which a quiz player starts at, is refused',
    files: { 'score_service.py': swap(SCORE_SERVICE, 'if score < 0:', 'if score <= 0:') },
    expect: { verdict: 'Wrong Answer', test: 'zero-is-a-valid-score' },
  },
  {
    id: 'refused-score-checked-after-the-write',
    why: 'the check comes after the write, so a refused score has already moved the player to the other game, or put a new player in a list with a negative score',
    files: { 'score_service.py': CHECK_AFTER_WRITE_SCORE },
    expect: { verdict: 'Wrong Answer', test: 'a-refused-score-changes-nothing' },
  },
  {
    id: 'best-score-kept',
    why: 'a player in the same game keeps the better of the old and the new score, so a lower new score does not replace the old one, which the page says it does',
    files: { 'score_service.py': swap(swap(SCORE_SERVICE, '    if scores.get(player_id) is None:', '    old = scores.get(player_id)\n    if old is None:'), 'scores.update(player_id, game_id=game_id, score=score)', 'scores.update(player_id, game_id=game_id, score=max(score, old["score"]) if old["game_id"] == game_id else score)') },
    expect: { verdict: 'Wrong Answer', test: 'a-lower-score-replaces-the-old' },
  },
  {
    id: 'empty-game-is-not-found',
    why: 'a game nobody has scored in answers an error, where the page promises an empty list, so a match that has just begun fails for everyone who opens it',
    files: { 'top_service.py': UNKNOWN_GAME_TOP },
    expect: { verdict: 'Wrong Answer', test: 'an-empty-game-has-an-empty-list' },
  },
  {
    id: 'no-fallback-when-the-cache-is-down',
    why: 'the list read treats the cache as always there: when it does not answer, the read ends in an error although every score is in the database',
    files: { 'top_service.py': swap(swap(swap(TOP_SERVICE, READ_GUARD, '    top = lists.get(game_id)\n'), FILL_GUARD, '        lists.set(game_id, top)\n'), ', Unavailable, Timeout', '') },
    expect: { verdict: 'Runtime Error', test: 'list-while-the-cache-times-out', message: 'while top_cache timed out on cache.get, GET /games/' },
  },
  {
    id: 'cache-fill-failure-not-caught',
    why: 'the read survives a failed cache read but not the failed write that keeps the list for the next read, so a cache that is down for a few calls fails the read after all',
    files: { 'top_service.py': swap(TOP_SERVICE, FILL_GUARD, '        lists.set(game_id, top)\n') },
    expect: { verdict: 'Wrong Answer', test: 'list-while-the-cache-is-down' },
  },
  {
    id: 'clearing-failure-not-caught',
    why: 'the submit clears the cached lists it changed and does not expect that to fail: with the cache down the score is stored but the submit answers an error, and the player sends it again',
    files: { 'score_service.py': CLEARING_NOT_CAUGHT_SCORE },
    canvas: clearingCanvas,
    expect: { verdict: 'Wrong Answer', test: 'submit-while-the-cache-is-down' },
  },
  {
    id: 'missing-cache-wiring',
    why: 'the list service reads the cache but the canvas has no arrow to it',
    canvas: (c) => { dropEdge(c, 't1', 'tc'); dropEdge(c, 't2', 'tc') },
    expect: { verdict: 'Wiring Error' },
  },
]

// hidden tests no wrong design above is stopped by, each with the reason (the calibration test checks this list is exact)
const UNGUARDED = {
  'a-list-survives-the-cache-being-emptied': 'the one design it was written for keeps the scores only in the cache and has no store to fall back on, so the visible cache-timeout test (a Runtime Error) stops it first; a design that survived a timeout and still kept its scores only in the cache would meet this test',
  'submit-retry-after-a-database-error': 'a set of one row is one store call, and the fault fails one call and then lets the retry through, so there is no step between two calls for a design to be torn at; a design that swallows the error and answers as if it had stored the score is not seen by a test that is allowed to see an error or a success (orOk), and the retry then stores it',
}

// the kinds of generic test (JUDGE.md 8.9) no wrong design above is stopped by, each with the reason; same exactness check as UNGUARDED
const UNGUARDED_GENERIC = {
  restart: 'only a design whose state lives in the service itself loses a score at a restart, and two copies already fail it on the very first scenario (a score submitted to one copy is not seen by a list built on the other)',
  cacheFlush: 'only a design that keeps the scores in the cache loses them when it is emptied, and the one wrong design that does (scores-only-in-the-cache) has no store, so the visible cache-timeout test stops it before any hidden or generic test runs',
  retry: 'a submit sets the player\'s score, so a repeat is the same set and nothing remains to break but adding scores up, which the visible test a-new-score-replaces-the-old already fails and runs before the derived ones',
}

module.exports = { CORRECT, UNGUARDED, UNGUARDED_GENERIC, slug: SLUG, lookup, canvas, files, SOURCES, WRONG, startingFiles: (judge) => templateFiles(judge, files(), (name) => KINDS[name]), swap, node: node1 }
