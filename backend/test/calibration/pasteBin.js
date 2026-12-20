// Calibration designs for content/judges/paste-bin.json (JUDGE.md 8.4): a reference design, the starting design and wrong designs
// Why this file exists: same as orderStatus.js; the judge file's tests and caps are measured against real designs, so a known-right design is Accepted and
// each known mistake gets exactly its verdict and test. The wrong designs are test code, never served; the reference is the one design that is (content/solutions).
const path = require('path')
const { loadComponents } = require('../../services/componentStore')
const { templateFiles, loadSolution } = require('./kit')

const lookup = loadComponents(path.join(__dirname, '..', '..', '..', 'content', 'components.json')).lookup
const SLUG = 'paste-bin'

const node = (id, component, extra = {}) => ({ id, component, pos: [0, 0, 0], ...extra })

// The reference design (canvas and files) is content, content/solutions/<slug>.json, because readers are shown it once they are signed in
// Why it is read from there and not written here: one source means CI keeps proving that the design readers are served is Accepted, and the wrong designs
// below are made from the very text readers see, so the two can never drift apart
const SOLUTION = loadSolution(SLUG)
const canvas = () => structuredClone(SOLUTION.canvas)
const SOURCES = SOLUTION.files.files

// the opening side: the hot path. One cache lookup, the database only on a miss.
const OPEN = SOURCES['open_service.py']

// the creating side: one id that has never been used, written once
const CREATE = SOURCES['create_service.py']

const SCHEMA = SOURCES['pastes_db.py']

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

// the two checks of a create, as the reference writes them: wrong designs that are about something else keep them, so the visible size tests never stop them first
const EMPTY_CHECK = '    if not body:\n        raise UserError("empty_body")\n'
const SIZE_CHECK = '    if len(body) > MAX_CHARS:\n        raise UserError("too_large")\n'

// the cache-as-the-database mistake: a paste lives only in the cache, so it is gone when the cache is emptied
const CACHE_ONLY_OPEN = `from katta import cache, UserError

def get_paste(id):
    body = cache("paste_cache").get(id)
    if body is None:
        raise UserError("not_found")
    return {"id": id, "body": body}
`
const CACHE_ONLY_CREATE = `from katta import cache, new_id, UserError

MAX_CHARS = 10_000

def create_paste(body):
${EMPTY_CHECK}${SIZE_CHECK}    paste_id = new_id()[3:]
    cache("paste_cache").set(paste_id, body, ttl=100000)
    return {"id": paste_id}
`

// the opening side with no cache at all: every open reads the table
const NO_CACHE_OPEN = `from katta import db, UserError


def get_paste(id):
    row = db("pastes_db").Pastes.get(id)
    if row is None:
        raise UserError("not_found")
    return {"id": id, "body": row["body"]}
`

// the reference's try / except blocks of the opening side, named so a wrong design removes exactly one of them
const READ_GUARD = '    try:\n        body = pastes.get(id)\n    except (Unavailable, Timeout):\n        # the cache is only a shortcut: when it does not answer, the table still has the paste, so this open goes on as a miss\n        body = None\n'
const FILL_GUARD = '        try:\n            # a paste never changes, so whatever is cached is never stale and the cache\'s own lifetime is the only limit\n            pastes.set(id, body)\n        except (Unavailable, Timeout):\n            # the engineer is served all the same; the next open tries to keep the paste again\n            pass\n'

// the opening side that treats the cache as always there: a cache that does not answer ends the open with an error
const NO_FALLBACK_OPEN = swap(swap(swap(OPEN, READ_GUARD, '    body = pastes.get(id)\n'), FILL_GUARD, '        pastes.set(id, body)\n'), ', Unavailable, Timeout', '')

// the opening side that goes on without the cache when a read fails, but not when the fill after the read fails
const FILL_NOT_CAUGHT_OPEN = swap(OPEN, FILL_GUARD, '        pastes.set(id, body)\n')

// a create that also keeps the paste in the cache (write-through) and does not expect the cache to fail: the paste is stored, then the create ends in an error
const CACHE_WRITE_NOT_CAUGHT_CREATE = swap(swap(CREATE, 'from katta import db, new_id, UserError', 'from katta import db, cache, new_id, UserError'), '    return {"id": paste_id}\n', '    cache("paste_cache").set(paste_id, body)\n    return {"id": paste_id}\n')

// the create that takes its id from a counter kept in the cache: both copies share it, but an emptied cache starts it again at 1 and the first paste's id is handed out twice
const CACHE_COUNTER_CREATE = swap(swap(CREATE, 'from katta import db, new_id, UserError', 'from katta import db, cache, UserError'), '    paste_id = new_id()[3:]\n', '    counter = cache("paste_cache")\n    number = (counter.get("next_id") or 0) + 1\n    counter.set("next_id", number, ttl=100000)\n    paste_id = "p" + str(number)\n')

// a create that keeps the text with its lines trimmed at the end, as many editors do on save: the text no longer comes back as written
const TRIMMED_CREATE = swap(CREATE, '    paste_id = new_id()[3:]\n', '    body = "\\n".join(line.rstrip() for line in body.split("\\n"))\n    paste_id = new_id()[3:]\n')

// a create that answers a too-large text with the wrong status (400, not 413): written as a route, so its status is its own to choose
const WRONG_STATUS_CREATE = `from katta import db, new_id, app, HTTPException

MAX_CHARS = 10_000


@app.post("/pastes")
def make_paste(body):
    if not body:
        raise HTTPException(400, "empty_body")
    if len(body) > MAX_CHARS:
        # 400 is "your request is bad"; the contract says 413, "too large", and a client may treat the two differently
        raise HTTPException(400, "too_large")
    paste_id = new_id()[3:]
    db("pastes_db").Pastes.insert({"id": paste_id, "body": body})
    return {"id": paste_id}
`

// ---- correct designs: each differs from the reference in a way a real engineer would choose ----

// (b) counter ids: a counter row in the table, written in base 62 and moved with update_if, so two servers never take the same number
const COUNTER_SCHEMA = `from katta import Table, key


class Pastes(Table):
    id: str = key()
    body: str


class Counters(Table):
    # one row, named "pastes": how many ids have been handed out
    name: str = key()
    value: int
`
const COUNTER_CREATE = `from katta import db, UserError, DuplicateKeyError

MAX_CHARS = 10_000
DIGITS = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
# the first id is 10 million in base 62, so ids start at five characters and never at one
FIRST = 10_000_000


def _base62(n):
    out = ""
    while True:
        n, digit = divmod(n, 62)
        out = DIGITS[digit] + out
        if n == 0:
            return out


def _next_number(counters):
    # compare-and-set: the number is taken only if nobody moved the counter since it was read
    while True:
        row = counters.get("pastes")
        if row is None:
            try:
                counters.insert({"name": "pastes", "value": 1})
                return 1
            except DuplicateKeyError:
                continue
        if counters.update_if("pastes", expect={"value": row["value"]}, value=row["value"] + 1):
            return row["value"] + 1


def create_paste(body):
    # refused before a number is taken, so a refused paste costs no id
    if not body:
        raise UserError("empty_body")
    if len(body) > MAX_CHARS:
        raise UserError("too_large")
    store = db("pastes_db")
    paste_id = _base62(FIRST + _next_number(store.Counters))
    store.Pastes.insert({"id": paste_id, "body": body})
    return {"id": paste_id}
`

// (c) short random ids, checked against the table: a clash is looked for and never written, instead of being made unlikely by a long id
const CHECKED_IDS_CREATE = `from katta import db, new_id, UserError

MAX_CHARS = 10_000


def _free_id(pastes):
    # eight hex characters are short enough to share by voice; the table is asked, so a clash is never written
    paste_id = new_id()[3:11]
    while pastes.get(paste_id) is not None:
        paste_id = new_id()[3:11]
    return paste_id


def create_paste(body):
    if not body:
        raise UserError("empty_body")
    if len(body) > MAX_CHARS:
        raise UserError("too_large")
    pastes = db("pastes_db").Pastes
    paste_id = _free_id(pastes)
    pastes.insert({"id": paste_id, "body": body})
    return {"id": paste_id}
`

// (d) one server for both endpoints, written as folders with a helper file, and a write-through cache: a create puts the paste in the cache as well as the table
const SERVER_RULES = `from katta import new_id, HTTPException

MAX_CHARS = 10_000


def check_body(body):
    # one place for the rules of a text, so a route cannot forget one
    if not body:
        raise HTTPException(400, "empty_body")
    if len(body) > MAX_CHARS:
        raise HTTPException(413, "too_large")


def free_id(pastes):
    # a long id from the generator; the table is asked all the same, so a clash is never written
    paste_id = new_id()[3:]
    while pastes.get(paste_id) is not None:
        paste_id = new_id()[3:]
    return paste_id
`
const SERVER_ROUTES = `from katta import db, cache, app, HTTPException, Unavailable, Timeout
from .rules import check_body, free_id


@app.post("/pastes")
def make_paste(body):
    check_body(body)
    pastes = db("pastes_db").Pastes
    paste_id = free_id(pastes)
    pastes.insert({"id": paste_id, "body": body})
    try:
        # write-through: the paste that was just made is the one most likely to be opened next
        cache("paste_cache").set(paste_id, body)
    except (Unavailable, Timeout):
        # the paste is safe in the table, so a cache that does not answer does not fail the create
        pass
    return {"id": paste_id}


@app.get("/pastes/{id}")
def open_paste(id):
    cached = cache("paste_cache")
    try:
        body = cached.get(id)
    except (Unavailable, Timeout):
        # the cache is a shortcut: when it does not answer, the open goes on as a miss
        body = None
    if body is None:
        row = db("pastes_db").Pastes.get(id)
        if row is None:
            raise HTTPException(404, "not_found")
        body = row["body"]
        try:
            cached.set(id, body)
        except (Unavailable, Timeout):
            pass
    return {"id": id, "body": body}
`

// the canvas of (d): the same zones, cache and table, with one kind of server in each zone
const serverCanvas = (c) => {
  const keep = new Set(['viewer', 'author', 'lb', 'db', 'pc'])
  c.nodes = c.nodes.filter((n) => keep.has(n.id))
  node1(c, 'db').file = 'pastes_db/tables.py'
  node1(c, 'pc').file = 'paste_cache/cache.py'
  c.nodes.push(node('s1', 'server', { pos: [20, 0, 4], parent: 'za', props: { instances: 20 }, file: 'paste_server/routes.py' }), node('s2', 'server', { pos: [20, 0, 20], parent: 'zb', props: { instances: 20 }, file: 'paste_server/routes.py' }))
  c.edges = c.edges.filter((e) => keep.has(e.from) && keep.has(e.to))
  for (const s of ['s1', 's2']) c.edges.push({ from: 'lb', to: s }, { from: s, to: 'pc' }, { from: s, to: 'db' })
}
// the create servers also reach the cache, for the designs whose create uses it
const createsUseCache = (c) => { c.edges.push({ from: 'c1', to: 'pc' }, { from: 'c2', to: 'pc' }) }

// Designs that must be Accepted with every test passed, and with no hint but the ones an entry names (the judge never forces one answer).
// Each file list is the change from the reference: files given are replaced or added, null removes one. The correct-designs test runs each one the way it runs the reference.
const CORRECT = [
  {
    id: 'reference',
    why: 'the reference: long random ids, cache-aside, both size checks before the write, and a cache that is only a shortcut',
    files: {},
  },
  {
    id: 'counter-ids',
    why: 'ids come from a counter row in the table (base 62), moved with update_if, instead of random ids; the other rules are the reference\'s',
    files: { 'create_service.py': COUNTER_CREATE, 'pastes_db.py': COUNTER_SCHEMA },
  },
  {
    id: 'short-ids-checked-in-the-table',
    why: 'eight-character random ids, each looked up in the table before it is used, instead of a long id that is trusted not to repeat',
    files: { 'create_service.py': CHECKED_IDS_CREATE },
  },
  {
    id: 'one-server-write-through',
    why: 'one kind of server for both endpoints, written as folders with a helper file; a create writes the cache as well as the table (write-through)',
    files: { 'open_service.py': null, 'create_service.py': null, 'pastes_db.py': null, 'paste_cache.py': null, 'paste_server/routes.py': SERVER_ROUTES, 'paste_server/rules.py': SERVER_RULES, 'pastes_db/tables.py': SOURCES['pastes_db.py'], 'paste_cache/cache.py': SOURCES['paste_cache.py'] },
    canvas: serverCanvas,
    // advice, not a verdict: the judge notes that one server carries both a hot read and a rare write, which is the design's own choice
    hints: ['split_candidate'],
  },
]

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
    files: { 'open_service.py': NO_CACHE_OPEN },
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
    files: { 'create_service.py': swap(swap(CREATE, 'from katta import db, new_id, UserError\n', 'from katta import db, UserError\n\nNEXT = [0]\n'), '    paste_id = new_id()[3:]\n', '    NEXT[0] += 1\n    paste_id = "p" + str(NEXT[0])\n') },
    expect: { verdict: 'Runtime Error', test: 'two-pastes-stay-apart' },
  },
  {
    id: 'pastes-only-in-the-cache',
    why: 'the cache is used as the database, so a created paste is gone when the cache is emptied',
    files: { 'open_service.py': CACHE_ONLY_OPEN, 'create_service.py': CACHE_ONLY_CREATE, 'pastes_db.py': null },
    canvas: (c) => { c.nodes = c.nodes.filter((n) => n.id !== 'db'); c.edges = c.edges.filter((e) => e.from !== 'db' && e.to !== 'db'); c.edges.push({ from: 'c1', to: 'pc' }, { from: 'c2', to: 'pc' }) },
    // with no table to read, the paste is lost as soon as the cache does not answer: the visible cache-timeout test stops it before the hidden test of an emptied cache runs
    expect: { verdict: 'Runtime Error', test: 'open-while-the-cache-times-out' },
  },
  {
    id: 'long-paste-cut-short',
    why: 'the text is stored in a short column: only its first 1,000 characters are kept, so a paste of 10 KB comes back cut',
    files: { 'create_service.py': swap(CREATE, '"body": body}', '"body": body[:1000]}') },
    expect: { verdict: 'Wrong Answer', test: 'a-long-paste-comes-back-whole' },
  },
  {
    id: 'size-limit-not-enforced',
    why: 'the create never checks the size, so a text of any length is stored and cached, and the 10 KB the table and the cache were sized for means nothing',
    files: { 'create_service.py': swap(CREATE, SIZE_CHECK, '') },
    expect: { verdict: 'Wrong Answer', test: 'too-large-paste-is-refused' },
  },
  {
    id: 'empty-paste-accepted',
    why: 'the create never checks for an empty text, so an empty paste takes an id and opens to nothing',
    files: { 'create_service.py': swap(CREATE, EMPTY_CHECK, '') },
    expect: { verdict: 'Wrong Answer', test: 'empty-paste-is-refused' },
  },
  {
    id: 'too-large-answered-with-400',
    why: 'the size is checked, but the answer carries the status 400 and not the 413 the contract lists, so a client cannot tell "too large" from any other bad request',
    files: { 'create_service.py': WRONG_STATUS_CREATE },
    expect: { verdict: 'Wrong Answer', test: 'too-large-paste-is-refused' },
  },
  {
    id: 'limit-one-too-low',
    why: 'the check refuses a text of exactly 10,000 characters (>= and not >), so the longest paste the problem allows is refused',
    files: { 'create_service.py': swap(CREATE, 'len(body) > MAX_CHARS', 'len(body) >= MAX_CHARS') },
    expect: { verdict: 'Wrong Answer', test: 'a-long-paste-comes-back-whole' },
  },
  {
    id: 'trailing-spaces-trimmed',
    why: 'every line is trimmed at the end before the text is stored, as many editors do on save, so a log or a config does not come back as written',
    files: { 'create_service.py': TRIMMED_CREATE },
    expect: { verdict: 'Wrong Answer', test: 'a-paste-comes-back-exactly' },
  },
  {
    id: 'spaces-only-paste-refused',
    why: 'an empty text is found with body.strip(), so a paste of only spaces and blank lines is refused as empty although it is a paste',
    files: { 'create_service.py': swap(CREATE, '    if not body:\n', '    if not body.strip():\n') },
    expect: { verdict: 'Wrong Answer', test: 'a-paste-of-only-spaces-is-kept' },
  },
  {
    id: 'id-counter-kept-in-the-cache',
    why: 'the next id is a counter kept in the cache: both copies share it, but an emptied cache starts it again at 1, and the first paste\'s id is handed out a second time (its write is refused)',
    files: { 'create_service.py': CACHE_COUNTER_CREATE },
    canvas: createsUseCache,
    expect: { verdict: 'Wrong Answer', test: 'ids-stay-unique-after-the-cache-is-emptied' },
  },
  {
    id: 'no-fallback-when-the-cache-is-down',
    why: 'the open treats the cache as always there: when it does not answer, the open ends in an error although the paste is in the table',
    files: { 'open_service.py': NO_FALLBACK_OPEN },
    expect: { verdict: 'Runtime Error', test: 'open-while-the-cache-times-out', message: 'while paste_cache timed out on cache.get, GET /pastes/' },
  },
  {
    id: 'cache-fill-failure-not-caught',
    why: 'the open survives a failed cache read but not the failed write that keeps the paste for the next open, so a cache that is down for a few calls fails the open after all',
    files: { 'open_service.py': FILL_NOT_CAUGHT_OPEN },
    expect: { verdict: 'Wrong Answer', test: 'open-while-the-cache-is-down' },
  },
  {
    id: 'cache-write-not-caught',
    why: 'the create also writes the paste into the cache and does not expect that to fail: with the cache down the paste is stored but the create answers an error, and a retry would make a second paste',
    files: { 'create_service.py': CACHE_WRITE_NOT_CAUGHT_CREATE },
    canvas: createsUseCache,
    expect: { verdict: 'Wrong Answer', test: 'create-while-the-cache-is-down' },
  },
  {
    id: 'missing-open-wiring',
    why: 'the opening service reads the cache but the canvas has no arrow to it',
    canvas: (c) => { dropEdge(c, 'o1', 'pc'); dropEdge(c, 'o2', 'pc') },
    expect: { verdict: 'Wiring Error' },
  },
]

// hidden tests no wrong design above is stopped by, each with the reason (the calibration test checks this list is exact)
const UNGUARDED = {
  'open-after-the-cache-is-emptied': 'the one design it was written for keeps pastes only in the cache and has no table to fall back on, so the visible cache-timeout test (a Runtime Error) stops it first; a design that survived a timeout and still kept pastes only in the cache would meet this test',
}

// the kinds of generic test (JUDGE.md 8.9) no wrong design above is stopped by, each with the reason; same exactness check as UNGUARDED
const UNGUARDED_GENERIC = {
  restart: 'only a design whose state lives in the service itself loses a paste at a restart, and two copies already fail it on the first open (pastes made on one copy are opened on the other)',
  cacheFlush: 'only a design that keeps pastes in the cache loses them when it is emptied, and the one wrong design that does (pastes-only-in-the-cache) has no table, so the visible cache-timeout test stops it before any hidden or generic test runs',
}

module.exports = { CORRECT, UNGUARDED, UNGUARDED_GENERIC, slug: SLUG, lookup, canvas, files, SOURCES, WRONG, startingFiles: (judge) => templateFiles(judge, files(), (name) => KINDS[name]), swap, node: node1 }
