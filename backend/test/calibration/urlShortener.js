// Calibration designs for content/judges/url-shortener.json (JUDGE.md 8.4): a reference design, the starting design and wrong designs
// Why this file exists: same as orderStatus.js; the judge file's tests and caps are measured against real designs, so a known-right design is Accepted and
// each known mistake gets exactly its verdict and test. It is test code: nothing here is served to readers.
const path = require('path')
const { loadComponents } = require('../../services/componentStore')
const { templateFiles } = require('./kit')

const lookup = loadComponents(path.join(__dirname, '..', '..', '..', 'content', 'components.json')).lookup
const SLUG = 'url-shortener'

const node = (id, component, extra = {}) => ({ id, component, pos: [0, 0, 0], ...extra })

// The reference canvas: two zones, each with a server of the redirect service and one of the link-making service, one SQL database with a replica and a
// two-node link cache outside the zones, so every part on a request path survives losing one unit or one whole zone (JUDGE.md 5.5). The opening and the
// making are separate services because opens are 100 x the creates and the two grow differently (the article's two paths).
const canvas = () => ({
  v: 1,
  nodes: [
    node('phone', 'client', { app: 'customer_app' }),
    node('marketing', 'client', { app: 'marketing_tool' }),
    node('lb', 'load-balancer'),
    node('r1', 'server', { file: 'redirect_service.py', parent: 'za', props: { instances: 18 } }),
    node('r2', 'server', { file: 'redirect_service.py', parent: 'zb', props: { instances: 18 } }),
    node('m1', 'server', { file: 'link_service.py', parent: 'za', props: { instances: 2 } }),
    node('m2', 'server', { file: 'link_service.py', parent: 'zb', props: { instances: 2 } }),
    node('db', 'sql-database', { file: 'links_db.py', props: { replicas: 1 } }),
    node('lc', 'cache', { file: 'link_cache.py', props: { nodes: 2 } }),
  ],
  groups: [
    { id: 'za', kind: 'zone', label: 'Zone A', pos: [0, 0, 0], size: [1, 1] },
    { id: 'zb', kind: 'zone', label: 'Zone B', pos: [0, 0, 0], size: [1, 1] },
  ],
  edges: [
    ['phone', 'lb'], ['marketing', 'lb'], ['lb', 'r1'], ['lb', 'r2'], ['lb', 'm1'], ['lb', 'm2'],
    ['r1', 'lc'], ['r2', 'lc'], ['r1', 'db'], ['r2', 'db'], ['m1', 'db'], ['m2', 'db'],
  ].map(([from, to]) => ({ from, to })),
})

// the opening side: the hot path. One cache lookup, the database only on a miss.
const REDIRECT = `from katta import db, cache, now, UserError


def open_link(code):
    links = cache("link_cache")
    row = links.get(code)
    if row is None:
        # a miss: the one database read of an open, then kept for the next customer of the same promo link
        row = db("links_db").Links.get(code)
        if row is None:
            raise UserError("not_found")
        links.set(code, row)
    # checked on every open, cached or not: the cache may keep a link for an hour, but an expired link must stop at once
    if row["expires_at"] and now() >= row["expires_at"]:
        raise UserError("gone")
    return {"code": code, "url": row["url"]}
`

// the making side: a code that is free, or an alias that is not taken, written once
const LINKS = `from katta import db, new_id, now, UserError


def _link(row):
    return {"code": row["code"], "url": row["url"]}


def _free_code(links):
    # ids are random, so a code is checked against the table before it is used; the key makes a clash fail the insert instead of overwriting a link
    code = new_id()[3:11]
    while links.get(code) is not None:
        code = new_id()[3:11]
    return code


def create_link(url, alias, expires_in_s, idempotency_key):
    links = db("links_db").Links
    # a retried create (the marketing tool's connection dropped) must find the link it already made, not make a second one
    seen = links.find_one(idempotency_key=idempotency_key)
    if seen:
        return _link(seen)
    if alias:
        # an alias is a code somebody chose: if it is taken, the first link stays and this create is refused
        if links.get(alias) is not None:
            raise UserError("alias_taken")
        code = alias
    else:
        code = _free_code(links)
    links.insert({"code": code, "url": url, "expires_at": now() + expires_in_s if expires_in_s else 0, "idempotency_key": idempotency_key})
    return {"code": code, "url": url}
`

const SCHEMA = `from katta import Table, key, unique


class Links(Table):
    # the code is the key: every open is one lookup by it, with no second index on the hot path
    code: str = key()
    url: str
    expires_at: int
    idempotency_key: str = unique()
`

const SOURCES = {
  'redirect_service.py': REDIRECT,
  'link_service.py': LINKS,
  'links_db.py': SCHEMA,
  // 1 hour: the problem's "up to an hour" of freshness is the cache's whole life, and a link is checked for expiry on every open whatever the cache says
  'link_cache.py': 'from katta import Cache\n\n# 1 hour is the most the problem lets a cached link live; 1,000,000 holds the hot links the problem names, so the full hit ratio is earned\ncache = Cache(ttl_seconds=3600, eviction="lru", max_items=1_000_000)\n',
}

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
const CACHE_ONLY_REDIRECT = `from katta import cache, now, UserError


def open_link(code):
    row = cache("link_cache").get(code)
    if row is None:
        raise UserError("not_found")
    if row["expires_at"] and now() >= row["expires_at"]:
        raise UserError("gone")
    return {"code": code, "url": row["url"]}
`
const CACHE_ONLY_LINKS = `from katta import cache, new_id, now, UserError


def create_link(url, alias, expires_in_s, idempotency_key):
    links = cache("link_cache")
    seen = links.get("key:" + idempotency_key)
    if seen:
        return seen
    code = alias or new_id()[3:11]
    if alias and links.get(alias) is not None:
        raise UserError("alias_taken")
    result = {"code": code, "url": url}
    links.set(code, {"url": url, "expires_at": now() + expires_in_s if expires_in_s else 0}, ttl=100000)
    links.set("key:" + idempotency_key, result, ttl=100000)
    return result
`

// Each wrong design is the reference with one mistake. expect is the verdict and, for a failed correctness test, the id of the test that must be named.
// atCaps: the design must still fail when every setting is raised to the judge file's caps (it is wrong by design, not by size)
const WRONG = [
  {
    id: 'aliases-in-a-python-set',
    why: 'the aliases that are taken are kept in a module-level set: the service runs as two copies, so the copy that makes the second link has never heard of the first and goes on to write the same key',
    files: { 'link_service.py': swap(swap(swap(LINKS, 'def _link(row)', 'TAKEN = set()\n\n\ndef _link(row)'), '        if links.get(alias) is not None:\n', '        if alias in TAKEN:\n'), '        code = alias\n', '        code = alias\n        TAKEN.add(alias)\n') },
    // Runtime Error and not Wrong Answer: the copy that has not heard of the alias goes on to insert it, and the table's key refuses (a DuplicateKeyError), which is what a real table would do
    expect: { verdict: 'Runtime Error', test: 'alias-taken-is-refused' },
  },
  {
    id: 'alias-overwrites-the-first-link',
    why: 'the alias is refused, but only after the first link was already pointed at the new URL',
    files: { 'link_service.py': swap(LINKS, '        if links.get(alias) is not None:\n            raise UserError("alias_taken")\n', '        if links.get(alias) is not None:\n            links.update(alias, url=url)\n            raise UserError("alias_taken")\n') },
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
    files: { 'redirect_service.py': swap(swap(REDIRECT, '        links.set(code, row)\n    # checked on every open, cached or not: the cache may keep a link for an hour, but an expired link must stop at once\n    if row["expires_at"] and now() >= row["expires_at"]:\n        raise UserError("gone")\n', '        if row["expires_at"] and now() >= row["expires_at"]:\n            raise UserError("gone")\n        links.set(code, row)\n'), 'row = links.get(code)\n', 'row = links.get(code)\n    if row is not None:\n        return {"code": code, "url": row["url"]}\n') },
    expect: { verdict: 'Wrong Answer', test: 'expired-link-is-gone-even-when-cached' },
  },
  {
    id: 'no-idempotency-check',
    why: 'a retried create is not recognised, so it makes a second link with a second code',
    files: { 'link_service.py': swap(LINKS, '    seen = links.find_one(idempotency_key=idempotency_key)\n    if seen:\n        return _link(seen)\n', '') },
    expect: { verdict: 'Wrong Answer', test: 'generic-retry-create-then-open' },
  },
  {
    id: 'links-only-in-the-cache',
    why: 'the cache is used as the database, so a link is gone when the cache is emptied',
    files: { 'redirect_service.py': CACHE_ONLY_REDIRECT, 'link_service.py': CACHE_ONLY_LINKS, 'links_db.py': null },
    canvas: (c) => { c.nodes = c.nodes.filter((n) => n.id !== 'db'); c.edges = c.edges.filter((e) => e.from !== 'db' && e.to !== 'db'); c.edges.push({ from: 'm1', to: 'lc' }, { from: 'm2', to: 'lc' }) },
    expect: { verdict: 'Wrong Answer', test: 'open-after-the-cache-is-emptied' },
  },
  {
    id: 'no-cache',
    why: 'every open goes to the database, which at the rush (3 x the peak) must answer more reads a second than one primary and its one allowed replica can',
    files: { 'redirect_service.py': swap(swap(swap(REDIRECT, '    links = cache("link_cache")\n    row = links.get(code)\n    if row is None:\n', '    row = None\n    if row is None:\n'), '        links.set(code, row)\n', ''), 'from katta import db, cache, now, UserError', 'from katta import db, now, UserError') },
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
const UNGUARDED = {}

// the kinds of generic test (JUDGE.md 8.9) no wrong design above is stopped by, each with the reason; same exactness check as UNGUARDED
const UNGUARDED_GENERIC = {
  restart: 'only a design whose state lives in the service itself loses a link at a restart, and two copies already fail it on the first open (links made on one copy are opened on the other)',
  cacheFlush: 'only a design that keeps links in the cache loses them when it is emptied, and the problem\'s own hidden test open-after-the-cache-is-emptied is written for exactly that and runs before the generic one',
}

module.exports = { UNGUARDED, UNGUARDED_GENERIC, slug: SLUG, lookup, canvas, files, SOURCES, WRONG, startingFiles: (judge) => templateFiles(judge, files(), (name) => KINDS[name]), swap, node: node1 }
