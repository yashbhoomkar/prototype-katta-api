// Calibration designs for content/judges/url-shortener.json (JUDGE.md 8.4): the reference design, the starting design, correct alternatives and wrong designs.
// Used by judgeCalibration, judgeCorrectDesigns, judgeFolders and endpointKit; the wrong designs are test code, never served.
const path = require('path')
const { loadComponents } = require('../../services/componentStore')
const { templateFiles, loadSolution } = require('./kit')

const lookup = loadComponents(path.join(__dirname, '..', '..', '..', 'content', 'components.json')).lookup
// the problem these designs belong to; it also names the reference in content/solutions
const SLUG = 'url-shortener'

// one canvas node with the fields the validator needs, so a wrong design states only what it changes
const node = (id, component, extra = {}) => ({ id, component, pos: [0, 0, 0], ...extra })

// The reference design (canvas and files) is content, content/solutions/<slug>.json, because readers are shown it once they are signed in
// Why it is read from there and not written here: one source means CI keeps proving that the design readers are served is Accepted, and the wrong designs
// below are made from the very text readers see, so the two can never drift apart
const SOLUTION = loadSolution(SLUG)
// a fresh copy every time, so a wrong design that edits its canvas cannot change another's
const canvas = () => structuredClone(SOLUTION.canvas)
// the reference's files by name, which the wrong and correct designs edit as text
const SOURCES = SOLUTION.files.files

// the opening side: the hot path. One cache lookup, the database only on a miss.
const REDIRECT = SOURCES['redirect_service.py']

// the making side: a code that is free, or an alias that is not taken, written once
const LINKS = SOURCES['link_service.py']

const SCHEMA = SOURCES['links_db.py']

// which template each file starts as (its part decides, JUDGE.md 3)
const KINDS = { 'redirect_service.py': 'service', 'link_service.py': 'service', 'links_db.py': 'schema', 'link_cache.py': 'cache' }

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

// the cache-as-the-database mistake: a link lives only in the cache, so it is gone when the cache is emptied
// It checks the URL and the expiry as the reference does, so the only thing wrong with it is where the links live
const CACHE_ONLY_REDIRECT = `from katta import cache, now, UserError

def open_link(code):
    row = cache("link_cache").get(code)
    if row is None:
        raise UserError("not_found")
    if row["expires_at"] and now() >= row["expires_at"]:
        raise UserError("gone")
    return {"code": code, "url": row["url"]}
`
// the wrong design 'links-only-in-the-cache' (see WRONG): the cache is used as the database, so links are gone when it is emptied
const CACHE_ONLY_LINKS = `import re
from katta import cache, new_id, now, UserError

URL = re.compile(r"^https?://[^/?#\\s]+")

def create_link(url, alias, expires_in_s, idempotency_key):
    if not isinstance(url, str) or not URL.match(url):
        raise UserError("invalid_url")
    links = cache("link_cache")
    seen = links.get("key:" + idempotency_key)
    if seen:
        return seen
    code = alias or new_id()[3:11]
    old = links.get(code) if alias else None
    if old is not None and not (old["expires_at"] and now() >= old["expires_at"]):
        raise UserError("alias_taken")
    result = {"code": code, "url": url}
    links.set(code, {"url": url, "expires_at": now() + expires_in_s if expires_in_s else 0}, ttl=100000)
    links.set("key:" + idempotency_key, result, ttl=100000)
    return result
`

// the expiry check of an open, as the reference writes it (several wrong designs move or drop it)
const CHECK_EXPIRY = '    # checked on every open, cached or not: the cache may keep a link for an hour, but an expired link must stop at once\n    if row["expires_at"] and now() >= row["expires_at"]:\n        raise UserError("gone")\n'
swap(REDIRECT, CHECK_EXPIRY, CHECK_EXPIRY)

// the opening side without the cache: every open reads the database (the other rules are the reference's)
const NO_CACHE_REDIRECT = `from katta import db, now, UserError


def open_link(code):
    row = db("links_db").Links.get(code)
    if row is None:
        raise UserError("not_found")
${CHECK_EXPIRY}    return {"code": code, "url": row["url"]}
`

// the reference's opening side without the fallback: a cache that does not answer ends the open with an error, as a design that treats the cache as always there does
const NO_FALLBACK_REDIRECT = swap(
  swap(swap(REDIRECT, '    try:\n        row = links.get(code)\n    except (Unavailable, Timeout):\n        # the cache is only a shortcut: when it does not answer, the database still has the link, so this open goes on as a miss\n        row = None\n', '    row = links.get(code)\n'),
    '        try:\n            links.set(code, row)\n        except (Unavailable, Timeout):\n            # the customer is served all the same; the next open tries to keep the link again\n            pass\n', '        links.set(code, row)\n'),
  ', Unavailable, Timeout', ''
)

// the reference's opening side that goes on without the cache when a read fails, but not when the fill after the read fails
const FILL_NOT_CAUGHT_REDIRECT = swap(REDIRECT, '        try:\n            links.set(code, row)\n        except (Unavailable, Timeout):\n            # the customer is served all the same; the next open tries to keep the link again\n            pass\n', '        links.set(code, row)\n')

// the making side that marks the idempotency key as taken before the link is written, so a create that failed half way blocks its own retry
const CLAIM_FIRST_LINKS = swap(LINKS, '    links = db("links_db").Links\n', '    claims = cache("link_cache")\n    if claims.get("claim:" + idempotency_key):\n        raise UserError("in_progress")\n    claims.set("claim:" + idempotency_key, 1, ttl=3600)\n    links = db("links_db").Links\n')

// the making side that asks the database for a link with this key twice before it gives up, so one failed read does not fail the create
const RETRYING_LINKS = swap(swap(swap(LINKS, 'from katta import db, cache, new_id, now, UserError', 'from katta import db, cache, new_id, now, UserError, Unavailable, Timeout'),
  '    seen = links.find_one(idempotency_key=idempotency_key)\n', '    seen = _find_seen(links, idempotency_key)\n'),
  'def create_link(', 'def _find_seen(links, idempotency_key):\n    # a database that does not answer once is asked again before the create is given up\n    try:\n        return links.find_one(idempotency_key=idempotency_key)\n    except (Unavailable, Timeout):\n        return links.find_one(idempotency_key=idempotency_key)\n\n\ndef create_link(')

// the making side that answers a failed read by making the link under another key: the create succeeds, but the client\'s retry with its own key does not find it and makes a second link
const OTHER_KEY_LINKS = swap(swap(LINKS, 'from katta import db, cache, new_id, now, UserError', 'from katta import db, cache, new_id, now, UserError, Unavailable, Timeout'),
  '    seen = links.find_one(idempotency_key=idempotency_key)\n', '    try:\n        seen = links.find_one(idempotency_key=idempotency_key)\n    except (Unavailable, Timeout):\n        return create_link(url, alias, expires_in_s, idempotency_key + "-again")\n')

// ---- correct designs: each differs from the reference in a way a real engineer would choose ----

// (b) counter codes: a counter row in the database, written in base 62. The counter is moved with update_if, so two servers never take the same number
const COUNTER_SCHEMA = `from katta import Table, key, unique


class Links(Table):
    code: str = key()
    url: str
    expires_at: int
    idempotency_key: str = unique()


class Counters(Table):
    # one row, named "links": how many codes have been handed out
    name: str = key()
    value: int
`
const COUNTER_LINKS = `import re
from katta import db, cache, now, UserError, DuplicateKeyError

URL = re.compile(r"^https?://[^/?#\\s]+")
DIGITS = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
# the first code is 10 million in base 62, so codes start at five characters and never at one
FIRST = 10_000_000


def _base62(n):
    out = ""
    while True:
        n, digit = divmod(n, 62)
        out = DIGITS[digit] + out
        if n == 0:
            return out


def _is_expired(row):
    return bool(row["expires_at"]) and now() >= row["expires_at"]


def _next_number(counters):
    # compare-and-set: the number is taken only if nobody moved the counter since it was read
    while True:
        row = counters.get("links")
        if row is None:
            try:
                counters.insert({"name": "links", "value": 1})
                return 1
            except DuplicateKeyError:
                continue
        if counters.update_if("links", expect={"value": row["value"]}, value=row["value"] + 1):
            return row["value"] + 1


def _next_code(links, counters):
    code = _base62(FIRST + _next_number(counters))
    # an alias somebody chose may look like a counter code: skip it
    while links.get(code) is not None:
        code = _base62(FIRST + _next_number(counters))
    return code


def create_link(url, alias, expires_in_s, idempotency_key):
    if not isinstance(url, str) or not URL.match(url):
        raise UserError("invalid_url")
    links = db("links_db").Links
    seen = links.find_one(idempotency_key=idempotency_key)
    if seen:
        return {"code": seen["code"], "url": seen["url"]}
    expires_at = now() + expires_in_s if expires_in_s else 0
    old = links.get(alias) if alias else None
    if old is not None and not _is_expired(old):
        raise UserError("alias_taken")
    code = alias or _next_code(links, db("links_db").Counters)
    if old is None:
        links.insert({"code": code, "url": url, "expires_at": expires_at, "idempotency_key": idempotency_key})
    else:
        if not links.update_if(code, expect={"idempotency_key": old["idempotency_key"]}, url=url, expires_at=expires_at, idempotency_key=idempotency_key):
            raise UserError("alias_taken")
        cache("link_cache").delete(code)
    return {"code": code, "url": url}
`

// (c) one server for both endpoints, written as folders, with a write-through cache: a create writes the link into the cache, and a miss is remembered ("not found" is cached too)
const SERVER_CODES = `import random
import re
from katta import now

URL = re.compile(r"^https?://[^/?#\\s]+")
DIGITS = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"


def is_url(url):
    return isinstance(url, str) and URL.match(url) is not None


def is_expired(row):
    return bool(row["expires_at"]) and now() >= row["expires_at"]


def view(row):
    return {"code": row["code"], "url": row["url"]}


def new_code(links):
    # seven random characters; the table is asked, so a clash is never written
    while True:
        code = "".join(random.choice(DIGITS) for _ in range(7))
        if links.get(code) is None:
            return code
`
// (c) the routes file of the one server; its helper is SERVER_CODES, and the other files are copied from the reference (see CORRECT)
const SERVER_ROUTES = `from katta import db, cache, now, app, HTTPException, Unavailable, Timeout
from .codes import is_url, is_expired, view, new_code

@app.post("/links")
def make_link(url, alias, expires_in_s, idempotency_key):
    if not is_url(url):
        raise HTTPException(400, "invalid_url")
    links = db("link_db").Links
    seen = links.find_one(idempotency_key=idempotency_key)
    if seen:
        return view(seen)
    expires_at = now() + expires_in_s if expires_in_s else 0
    old = links.get(alias) if alias else None
    if old is not None and not is_expired(old):
        raise HTTPException(409, "alias_taken")
    code = alias or new_code(links)
    row = {"code": code, "url": url, "expires_at": expires_at, "idempotency_key": idempotency_key}
    if old is None:
        links.insert(row)
    elif not links.update_if(code, expect={"idempotency_key": old["idempotency_key"]}, url=url, expires_at=expires_at, idempotency_key=idempotency_key):
        raise HTTPException(409, "alias_taken")
    # write-through: the new link goes into the cache at once. This also replaces a remembered "not found" and the cached old link of a reused alias
    cache("link_cache").set(code, row)
    return view(row)


def _remember(cached, code, row):
    try:
        cached.set(code, row)
    except (Unavailable, Timeout):
        # the open is answered all the same; the next one tries to keep the link again
        pass


@app.get("/links/{code}")
def open_link(code):
    cached = cache("link_cache")
    try:
        row = cached.get(code)
    except (Unavailable, Timeout):
        # the cache is a shortcut: when it does not answer, the open goes on as a miss
        row = None
    if row is None:
        row = db("link_db").Links.get(code)
        if row is None:
            # remember "not found" like any link, for as long as the cache keeps entries; a create for this code replaces it
            _remember(cached, code, {"missing": True})
            raise HTTPException(404, "not_found")
        _remember(cached, code, row)
    if row.get("missing"):
        raise HTTPException(404, "not_found")
    if is_expired(row):
        raise HTTPException(410, "gone")
    return view(row)
`

// the canvas of (c): the same zones and the same cache and database, with one kind of server in each zone
const serverCanvas = (c) => {
  const keep = new Set(['phone', 'marketing', 'lb', 'db', 'lc'])
  c.nodes = c.nodes.filter((n) => keep.has(n.id))
  node1(c, 'db').file = 'link_db/tables.py'
  node1(c, 'lc').file = 'link_cache/cache.py'
  c.nodes.push(node('s1', 'server', { pos: [20, 0, 4], parent: 'za', props: { instances: 20 }, file: 'link_server/routes.py' }), node('s2', 'server', { pos: [20, 0, 20], parent: 'zb', props: { instances: 20 }, file: 'link_server/routes.py' }))
  c.edges = c.edges.filter((e) => keep.has(e.from) && keep.has(e.to))
  for (const s of ['s1', 's2']) c.edges.push({ from: 'lb', to: s }, { from: s, to: 'lc' }, { from: s, to: 'db' })
}

// the opening side of 'negative-cache-60s': a "not found" is remembered for 60 seconds (short, because a link may be made at any moment), a found link for as long as the cache keeps it
// Why it is a correct design: the 60 s belongs to the "not found" entries only, so the hit ratio of real links must not be scaled by it (JUDGE.md 5.4)
const NEGATIVE_CACHE_REDIRECT = `from katta import db, cache, now, UserError, Unavailable, Timeout


def open_link(code):
    links = cache("link_cache")
    try:
        row = links.get(code)
    except (Unavailable, Timeout):
        row = None
    if row is None:
        row = db("links_db").Links.get(code)
        if row is None:
            try:
                # a short life, so a link made a minute later is found without the create having to know about this entry
                links.set(code, {"missing": True}, ttl=60)
            except (Unavailable, Timeout):
                pass
            raise UserError("not_found")
        try:
            links.set(code, row)
        except (Unavailable, Timeout):
            pass
    if row.get("missing"):
        raise UserError("not_found")
    if row["expires_at"] and now() >= row["expires_at"]:
        raise UserError("gone")
    return {"code": code, "url": row["url"]}
`
// the create of 'negative-cache-60s': it forgets the code in the cache after every create, so a remembered "not found" never hides the new link
const NEGATIVE_CACHE_LINKS = swap(swap(LINKS, '        # the cache may still hold the old link (it can keep one for an hour): forget it, so the next open reads the new one\n        cache("link_cache").delete(code)\n', ''), '    return {"code": code, "url": url}\n', '    # the cache may hold the old link of a reused alias, or a "not found" for this code: forget it, so the next open reads the new link\n    cache("link_cache").delete(code)\n    return {"code": code, "url": url}\n')

// Designs that must be Accepted with every test passed, and with no hint but the ones an entry names (the judge never forces one answer).
// Each file list is the change from the reference: files given are replaced or added, null removes one.
// The calibration test runs each one the way it runs the reference.
const CORRECT = [
  {
    id: 'reference',
    why: 'the reference: random codes, cache-aside, a create that clears the cache when it hands an expired alias to a new link, and a "not found" that is never remembered',
    files: {},
  },
  {
    id: 'counter-codes',
    why: 'codes come from a counter row in the database (base 62), moved with update_if, instead of random ids; the other rules are the reference\'s',
    files: { 'link_service.py': COUNTER_LINKS, 'links_db.py': COUNTER_SCHEMA },
  },
  {
    id: 'retries-the-database-inside',
    why: 'a create asks the database for its idempotency key twice before it gives up, so a single database error does not reach the client; the other rules are the reference\'s',
    files: { 'link_service.py': RETRYING_LINKS },
  },
  {
    id: 'negative-cache-60s',
    why: 'an open that finds no link remembers "not found" for 60 seconds (ttl=60 on that set only) and a create forgets the code; the 60 s must not scale the hit ratio of real links, which live as long as the cache keeps them',
    files: { 'redirect_service.py': NEGATIVE_CACHE_REDIRECT, 'link_service.py': NEGATIVE_CACHE_LINKS },
  },
  {
    id: 'one-server-write-through',
    why: 'one kind of server for both endpoints, written as folders with a helper file; a create writes the cache (write-through) and an open remembers "not found", which the create then replaces',
    files: { 'redirect_service.py': null, 'link_service.py': null, 'links_db.py': null, 'link_cache.py': null, 'link_server/routes.py': SERVER_ROUTES, 'link_server/codes.py': SERVER_CODES, 'link_db/tables.py': SOURCES['links_db.py'], 'link_cache/cache.py': SOURCES['link_cache.py'] },
    canvas: serverCanvas,
    // advice, not a verdict: the judge notes that one server carries both a hot read and a rare write, which is the design's own choice
    hints: ['split_candidate'],
  },
]

// the link service of the reference without the cache: the no-cache design has no cache to clear
const LINKS_NO_CACHE = swap(swap(swap(LINKS, 'from katta import db, cache, new_id', 'from katta import db, new_id'), '        # the cache may still hold the old link (it can keep one for an hour): forget it, so the next open reads the new one\n', ''), '        cache("link_cache").delete(code)\n', '')

// Each wrong design is the reference with one mistake. expect is the verdict and, for a failed correctness test, the id of the test that must be named.
// atCaps: the design must still fail when every setting is raised to the judge file's caps (it is wrong by design, not by size)
const WRONG = [
  {
    id: 'aliases-in-a-python-set',
    why: 'the aliases that are taken are kept in a module-level set: the service runs as two copies, so the copy that makes the second link has never heard of the first and goes on to write the same key',
    files: { 'link_service.py': swap(swap(swap(LINKS, 'def _link(row)', 'TAKEN = set()\n\n\ndef _link(row)'), '        old = links.get(alias)\n', '        old = links.get(alias) if alias in TAKEN else None\n'), '        code = alias\n', '        code = alias\n        TAKEN.add(alias)\n') },
    // Runtime Error and not Wrong Answer: the copy that has not heard of the alias goes on to insert it, and the table's key refuses (a DuplicateKeyError), which is what a real table would do
    expect: { verdict: 'Runtime Error', test: 'alias-taken-is-refused' },
  },
  {
    id: 'alias-overwrites-the-first-link',
    why: 'the alias is refused, but only after the first link was already pointed at the new URL',
    files: { 'link_service.py': swap(LINKS, '            raise UserError("alias_taken")\n        code = alias\n', '            links.update(alias, url=url)\n            raise UserError("alias_taken")\n        code = alias\n') },
    expect: { verdict: 'Wrong Answer', test: 'alias-taken-keeps-the-first-link' },
  },
  {
    id: 'codes-from-a-tiny-space',
    why: 'a code is two hex characters (256 of them), so within forty links two share a code and the later one cannot be written or overwrites the earlier',
    files: { 'link_service.py': swap(LINKS, '    code = new_id()[3:11]\n    while links.get(code) is not None:\n        code = new_id()[3:11]\n    return code\n', '    return new_id()[3:5]\n') },
    expect: { verdict: 'Wrong Answer', test: 'codes-never-repeat' },
  },
  {
    id: 'expiry-ignored-on-a-cached-link',
    why: 'the expiry is checked only when the link is read from the database, so a link that was cached while it was alive keeps opening after it expired',
    files: { 'redirect_service.py': swap(swap(swap(REDIRECT, CHECK_EXPIRY, ''), '        try:\n            links.set(code, row)\n', '        if row["expires_at"] and now() >= row["expires_at"]:\n            raise UserError("gone")\n        try:\n            links.set(code, row)\n'), '    if row is None:\n        # a miss', '    if row is not None:\n        return {"code": code, "url": row["url"]}\n    if row is None:\n        # a miss') },
    expect: { verdict: 'Wrong Answer', test: 'expired-link-is-gone-even-when-cached' },
  },
  {
    id: 'no-idempotency-check',
    why: 'a retried create is not recognised, so it makes a second link with a second code',
    files: { 'link_service.py': swap(LINKS, '    seen = links.find_one(idempotency_key=idempotency_key)\n    if seen:\n        return _link(seen)\n', '') },
    expect: { verdict: 'Wrong Answer', test: 'create-retry-after-a-database-error' },
  },
  {
    id: 'invalid-url-accepted',
    why: 'the URL is never looked at, so an address a browser cannot open (another scheme, no host) gets a code and the customer lands on an error page',
    files: { 'link_service.py': swap(LINKS, '    if not isinstance(url, str) or not URL.match(url):\n        raise UserError("invalid_url")\n', '') },
    expect: { verdict: 'Wrong Answer', test: 'invalid-url-is-refused' },
  },
  {
    id: 'invalid-url-stored-then-refused',
    why: 'the URL is checked only after the alias was written, so the refused create still takes the alias: the alias opens a link nobody made',
    files: { 'link_service.py': swap(swap(LINKS, '    if not isinstance(url, str) or not URL.match(url):\n        raise UserError("invalid_url")\n', ''), '    return {"code": code, "url": url}\n', '    if not isinstance(url, str) or not URL.match(url):\n        raise UserError("invalid_url")\n    return {"code": code, "url": url}\n') },
    expect: { verdict: 'Wrong Answer', test: 'invalid-url-is-refused' },
  },
  {
    id: 'expired-alias-refused',
    why: 'any alias that has a row is taken, even when its link has expired, so an alias that is free can never be used again',
    files: { 'link_service.py': swap(LINKS, '        if old is not None and not _is_expired(old):\n', '        if old is not None:\n') },
    expect: { verdict: 'Wrong Answer', test: 'expired-alias-can-be-taken-again' },
  },
  {
    id: 'reused-alias-opens-the-old-link',
    why: 'an expired alias is handed to the new link in the database, but the cache still holds the old link, which is gone for up to an hour',
    files: { 'link_service.py': LINKS_NO_CACHE },
    expect: { verdict: 'Wrong Answer', test: 'expired-alias-can-be-taken-again' },
  },
  {
    id: 'not-found-remembered-for-good',
    why: 'a code that was looked up and does not exist is cached as "missing" and a create never clears it, so an alias made afterwards does not open',
    files: { 'redirect_service.py': swap(swap(REDIRECT, '            raise UserError("not_found")\n        try:\n', '            links.set(code, {"missing": True, "expires_at": 0, "url": ""})\n            raise UserError("not_found")\n        try:\n'), '    # checked on every open', '    if row.get("missing"):\n        raise UserError("not_found")\n    # checked on every open') },
    expect: { verdict: 'Wrong Answer', test: 'alias-made-after-a-miss-opens' },
  },
  {
    id: 'alias-of-an-expiring-link-is-free',
    why: 'only a link with no expiry keeps its alias, so an alias whose link has an expiry is handed out again before that expiry',
    files: { 'link_service.py': swap(LINKS, '        if old is not None and not _is_expired(old):\n', '        if old is not None and not old["expires_at"]:\n') },
    expect: { verdict: 'Wrong Answer', test: 'live-alias-stays-taken-until-it-expires' },
  },
  {
    id: 'default-expiry-of-30-days',
    why: 'a link made with no expiry gets a default of 30 days, so it stops opening a month later although marketing asked for no expiry',
    files: { 'link_service.py': swap(LINKS, '    expires_at = now() + expires_in_s if expires_in_s else 0\n', '    expires_at = now() + (expires_in_s or 30 * 86400)\n') },
    expect: { verdict: 'Wrong Answer', test: 'no-expiry-never-expires' },
  },
  {
    id: 'no-fallback-when-the-cache-is-down',
    why: 'the cache is treated as always there: when it does not answer, the open ends with an error, although the database still has the link',
    files: { 'redirect_service.py': NO_FALLBACK_REDIRECT },
    expect: { verdict: 'Runtime Error', test: 'open-while-the-cache-times-out', message: 'while link_cache timed out on cache.get, GET /links/' },
  },
  {
    id: 'cache-fill-failure-not-caught',
    why: 'a failed cache read is survived, but a failed cache fill after the read ends the open with an error (it only shows when the cache is down for more than one call)',
    files: { 'redirect_service.py': FILL_NOT_CAUGHT_REDIRECT },
    expect: { verdict: 'Wrong Answer', test: 'open-while-the-cache-is-down' },
  },
  {
    id: 'retry-under-another-key',
    why: 'a create that hits a database error makes the link again under another key and succeeds, so the client\'s retry with its own key finds nothing and makes a second link with a second code',
    files: { 'link_service.py': OTHER_KEY_LINKS },
    expect: { verdict: 'Wrong Answer', test: 'create-retry-after-a-database-error' },
  },
  {
    id: 'claim-before-write',
    why: 'a create marks its idempotency key as taken before the link is written, so a create that hit a database error is refused when it is retried',
    files: { 'link_service.py': CLAIM_FIRST_LINKS },
    expect: { verdict: 'Wrong Answer', test: 'create-retry-after-a-database-error' },
  },
  {
    id: 'links-only-in-the-cache',
    why: 'the cache is used as the database, so a link is gone when the cache is emptied',
    files: { 'redirect_service.py': CACHE_ONLY_REDIRECT, 'link_service.py': CACHE_ONLY_LINKS, 'links_db.py': null },
    canvas: (c) => { c.nodes = c.nodes.filter((n) => n.id !== 'db'); c.edges = c.edges.filter((e) => e.from !== 'db' && e.to !== 'db') },
    // Runtime Error and not Wrong Answer: the visible test that makes the cache fail comes first, and a design with no database has nothing to fall back on
    expect: { verdict: 'Runtime Error', test: 'open-while-the-cache-times-out' },
  },
  {
    id: 'no-cache',
    why: 'every open goes to the database, which at the rush (3 x the peak) must answer more reads a second than one primary and its one allowed replica can',
    files: { 'link_service.py': LINKS_NO_CACHE, 'redirect_service.py': NO_CACHE_REDIRECT },
    canvas: (c) => { c.nodes = c.nodes.filter((n) => n.id !== 'lc'); c.edges = c.edges.filter((e) => e.to !== 'lc') },
    expect: { verdict: "Doesn't Scale", test: 'rush-hour' },
    atCaps: true,
  },
  {
    id: 'one-database-no-replica',
    why: 'a single database with no replica is a single point of failure for every link',
    canvas: (c) => { node1(c, 'db').props = { replicas: 0 } },
    expect: { verdict: 'Not Fault Tolerant', test: 'one-down' },
  },
  {
    id: 'empty-zones',
    why: 'two zones are drawn but no part is inside either (no part has a zone as its parent), so losing a zone loses nothing and a copy of each part in each zone is the one thing a zone test asks for: the zones protect nothing, and the whole design is one failure domain',
    canvas: (c) => { for (const n of c.nodes) delete n.parent; for (const g of c.groups) g.pos = [20, 0, 7] },
    expect: { verdict: 'Not Fault Tolerant', test: 'zone-down', message: 'no zone holds a copy of' },
  },
  {
    id: 'one-small-redirect-server',
    why: 'one instance of the redirect service cannot take the peak',
    canvas: (c) => { for (const e of [['lb', 'r2'], ['r2', 'lc'], ['r2', 'db']]) dropEdge(c, e[0], e[1]); c.nodes = c.nodes.filter((n) => n.id !== 'r2'); node1(c, 'r1').props = { instances: 1 } },
    expect: { verdict: "Doesn't Scale", test: 'peak' },
  },
  {
    id: 'missing-redirect-wiring',
    why: 'the redirect service reads the cache but the canvas has no arrow to it',
    canvas: (c) => { dropEdge(c, 'r1', 'lc'); dropEdge(c, 'r2', 'lc') },
    expect: { verdict: 'Wiring Error' },
  },
]

// hidden tests no wrong design above is stopped by, each with the reason (the calibration test checks this list is exact)
const UNGUARDED = {
  'open-after-the-cache-is-emptied': 'a design that keeps its links only in the cache is now stopped earlier, by the visible test that makes the cache fail (it has no database to fall back on), and a design that does keep them in the database survives an emptied cache'
}

// the kinds of generic test (JUDGE.md 8.9) no wrong design above is stopped by, each with the reason; same exactness check as UNGUARDED
const UNGUARDED_GENERIC = {
  retry: 'a design that does not recognise a retried create is already stopped by the problem\'s own hidden test create-retry-after-a-database-error, which retries the same create twice and runs before the generic one',
  restart: 'only a design whose state lives in the service itself loses a link at a restart, and two copies already fail it on the first open (links made on one copy are opened on the other)',
  cacheFlush: 'only a design that keeps links in the cache loses them when it is emptied, and the problem\'s own hidden test open-after-the-cache-is-emptied is written for exactly that and runs before the generic one',
}

module.exports = { CORRECT, UNGUARDED, UNGUARDED_GENERIC, slug: SLUG, lookup, canvas, files, SOURCES, WRONG, startingFiles: (judge) => templateFiles(judge, files(), (name) => KINDS[name]), swap, node: node1 }
