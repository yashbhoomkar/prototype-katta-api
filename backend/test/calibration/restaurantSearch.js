// Calibration designs for content/judges/restaurant-search.json (JUDGE.md 8.4): a reference design, the starting design and wrong designs
// Why this file exists: same as orderStatus.js; the judge file's tests and caps are measured against real designs. Test code: nothing here is served.
const path = require('path')
const { loadComponents } = require('../../services/componentStore')
const { templateFiles } = require('./kit')

const lookup = loadComponents(path.join(__dirname, '..', '..', '..', 'content', 'components.json')).lookup
const SLUG = 'restaurant-search'

const node = (id, component, extra = {}) => ({ id, component, pos: [0, 0, 0], ...extra })

// The reference canvas: two zones, each with a server of the search service and one of the listing service, a three-node search engine and a two-node
// results cache outside the zones, so every part on a request path survives losing one unit or one whole zone (JUDGE.md 5.5)
const canvas = () => ({
  v: 1,
  nodes: [
    node('app', 'client', { app: 'customer_app' }),
    node('restaurants', 'client', { app: 'restaurant_app' }),
    node('lb', 'load-balancer'),
    node('s1', 'server', { file: 'search_service.py', parent: 'za', props: { instances: 14 } }),
    node('s2', 'server', { file: 'search_service.py', parent: 'zb', props: { instances: 14 } }),
    node('l1', 'server', { file: 'listing_service.py', parent: 'za', props: { instances: 2 } }),
    node('l2', 'server', { file: 'listing_service.py', parent: 'zb', props: { instances: 2 } }),
    node('index', 'search-engine', { file: 'listings_index.py', props: { nodes: 3 } }),
    node('rc', 'cache', { file: 'search_cache.py', props: { nodes: 2 } }),
  ],
  groups: [
    { id: 'za', kind: 'zone', label: 'Zone A', pos: [0, 0, 0], size: [1, 1] },
    { id: 'zb', kind: 'zone', label: 'Zone B', pos: [0, 0, 0], size: [1, 1] },
  ],
  edges: [
    ['app', 'lb'], ['restaurants', 'lb'], ['lb', 's1'], ['lb', 's2'], ['lb', 'l1'], ['lb', 'l2'],
    ['s1', 'index'], ['s2', 'index'], ['s1', 'rc'], ['s2', 'rc'], ['l1', 'index'], ['l2', 'index'],
  ].map(([from, to]) => ({ from, to })),
})

const SEARCH = `from katta import db, cache


def search(query, area):
    # capitals and extra spaces must not change the search, so the words are normalised before anything is looked up
    term = " ".join(query.lower().split())
    results = cache("search_cache")
    # the area is part of the key: the same words in another area are another answer (who delivers there differs)
    cache_key = term + "|" + area
    hit = results.get(cache_key)
    if hit is not None:
        return hit
    rows = db("listings_index").Listings.find(term=term, area=area, is_open=True) if term else []
    # one restaurant may match twice (a whole dish and a word of another); it counts once, by its better match
    best = {}
    for row in rows:
        score = 2 if row["kind"] == "dish" else 1
        if row["restaurant_id"] not in best or score > best[row["restaurant_id"]][0]:
            best[row["restaurant_id"]] = (score, {"restaurant_id": row["restaurant_id"], "name": row["name"], "eta_minutes": row["eta_minutes"]})
    # ranking: a whole-dish match first, then the soonest delivery, then the name so equal times keep one order
    ranked = sorted(best.values(), key=lambda m: (-m[0], m[1]["eta_minutes"], m[1]["name"]))
    result = {"query": term, "area": area, "results": [m[1] for m in ranked]}
    # kept for the cache file's TTL only: a menu change reaches the search within that time, which is the problem's "under a minute"
    results.set(cache_key, result)
    return result
`

const LISTING = `from katta import db, UserError


def list_restaurant(restaurant_id, name, area, eta_minutes, dishes):
    listings = db("listings_index").Listings
    old = listings.find(restaurant_id=restaurant_id)
    # a restaurant that was closed stays closed when its menu changes
    is_open = old[0]["is_open"] if old else True
    # everything the restaurant had listed is replaced, so a dish taken off the menu stops matching
    for row in old:
        listings.delete(row["id"])
    rows = {}
    for dish in dishes:
        whole = " ".join(dish.lower().split())
        rows[restaurant_id + "/dish/" + whole] = (whole, "dish")
        for word in whole.split():
            rows.setdefault(restaurant_id + "/word/" + word, (word, "word"))
    for row_id, (term, kind) in rows.items():
        listings.insert({"id": row_id, "restaurant_id": restaurant_id, "term": term, "kind": kind, "area": area,
                         "name": name, "eta_minutes": eta_minutes, "is_open": is_open})
    return {"restaurant_id": restaurant_id, "dishes": len(dishes), "is_open": is_open}


def set_open(restaurant_id, is_open):
    listings = db("listings_index").Listings
    rows = listings.find(restaurant_id=restaurant_id)
    if not rows:
        raise UserError("unknown_restaurant")
    for row in rows:
        listings.update(row["id"], is_open=is_open)
    return {"restaurant_id": restaurant_id, "dishes": len([r for r in rows if r["kind"] == "dish"]), "is_open": is_open}
`

const SCHEMA = `from katta import Table, key, index


class Listings(Table):
    # one row per thing a customer can type: a whole dish ("pad thai") and each word of it ("pad", "thai")
    id: str = key()
    term: str = index()
    area: str = index()
    restaurant_id: str = index()
    kind: str
    name: str
    eta_minutes: int
    is_open: bool
`

const SOURCES = {
  'search_service.py': SEARCH,
  'listing_service.py': LISTING,
  'listings_index.py': SCHEMA,
  // 30 s: a menu change must be searchable within a minute, and the search cannot know which cached answers a change touches, so the cache's life is the limit
  'search_cache.py': 'from katta import Cache\n\n# 30 s: a menu change must be searchable within a minute, and a cached answer cannot be traced back to the menu that made it\ncache = Cache(ttl_seconds=30, eviction="lru", max_items=200_000)\n',
}
const KINDS = { 'search_service.py': 'service', 'listing_service.py': 'service', 'listings_index.py': 'schema', 'search_cache.py': 'cache' }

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

const WRONG = [
  {
    id: 'listings-in-a-python-dict',
    why: 'listings kept in a module-level dict: two copies of the service each have their own, so what one stored the other cannot find',
    files: {
      'listing_service.py': swap(swap(LISTING, 'def list_restaurant', 'KNOWN = {}\n\n\ndef list_restaurant'), '    return {"restaurant_id": restaurant_id, "dishes": len(dishes), "is_open": is_open}\n', '    KNOWN[restaurant_id] = is_open\n    return {"restaurant_id": restaurant_id, "dishes": len(dishes), "is_open": is_open}\n').replace('    rows = listings.find(restaurant_id=restaurant_id)\n    if not rows:', '    rows = listings.find(restaurant_id=restaurant_id)\n    if restaurant_id not in KNOWN:'),
    },
    expect: { verdict: 'Wrong Answer', test: 'closed-restaurants-are-hidden' },
  },
  {
    id: 'state-on-an-imported-class',
    why: 'listings kept as an attribute of an imported class, which every copy would share and a restart would not clear',
    files: { 'listing_service.py': swap(swap(LISTING, 'from katta import', 'from collections import Counter\nfrom katta import'), '    return {"restaurant_id": restaurant_id, "dishes": len(dishes), "is_open": is_open}\n', '    Counter.listed = {restaurant_id: dishes}\n    return {"restaurant_id": restaurant_id, "dishes": len(dishes), "is_open": is_open}\n') },
    expect: { verdict: 'Compile Error' },
  },
  {
    id: 'state-through-an-alias',
    why: 'the same through an alias (C = Counter), which the compile-time check cannot see, so the runtime guard has to stop it',
    files: { 'listing_service.py': swap(swap(LISTING, 'from katta import', 'from collections import Counter\nfrom katta import'), '    return {"restaurant_id": restaurant_id, "dishes": len(dishes), "is_open": is_open}\n', '    C = Counter\n    C.listed = {restaurant_id: dishes}\n    return {"restaurant_id": restaurant_id, "dishes": len(dishes), "is_open": is_open}\n') },
    expect: { verdict: 'Runtime Error', test: 'fastest-first' },
  },
  {
    id: 'ranking-ignores-delivery-time',
    why: 'results come back in the order the engine stored them, not fastest first',
    files: { 'search_service.py': swap(SEARCH, 'key=lambda m: (-m[0], m[1]["eta_minutes"], m[1]["name"])', 'key=lambda m: -m[0]') },
    expect: { verdict: 'Wrong Answer', test: 'fastest-first' },
  },
  {
    id: 'closed-restaurants-shown',
    why: 'the search does not filter on is_open, so a closed restaurant still shows',
    files: { 'search_service.py': swap(SEARCH, 'find(term=term, area=area, is_open=True)', 'find(term=term, area=area)') },
    expect: { verdict: 'Wrong Answer', test: 'closed-restaurants-are-hidden' },
  },
  {
    id: 'words-not-normalised',
    why: 'the words are used as typed, so capitals and extra spaces find nothing',
    files: { 'search_service.py': swap(SEARCH, '    term = " ".join(query.lower().split())\n', '    term = query\n') },
    expect: { verdict: 'Wrong Answer', test: 'spaces-and-capitals' },
  },
  {
    id: 'cache-key-ignores-the-area',
    why: 'the cache key is the words only, so the answer for one area is served to another',
    files: { 'search_service.py': swap(SEARCH, 'cache_key = term + "|" + area', 'cache_key = term') },
    expect: { verdict: 'Wrong Answer', test: 'area-is-part-of-the-search' },
  },
  {
    id: 'cache-lives-five-minutes',
    why: 'a cached answer lives 5 minutes, so a sold-out dish keeps showing for longer than the problem allows',
    files: { 'search_cache.py': 'from katta import Cache\n\ncache = Cache(ttl_seconds=300, eviction="lru", max_items=200_000)\n' },
    expect: { verdict: 'Wrong Answer', test: 'menu-change-searchable-in-a-minute' },
  },
  {
    id: 'search-without-an-index',
    why: 'no field the search asks about has an index, so every search reads the whole table',
    files: { 'listings_index.py': swap(swap(swap(SCHEMA, 'term: str = index()', 'term: str'), 'area: str = index()', 'area: str'), 'restaurant_id: str = index()', 'restaurant_id: str') },
    expect: { verdict: "Doesn't Scale", test: 'peak' },
    atCaps: true,
  },
  {
    id: 'no-cache',
    why: 'every search goes to the search engine, which cannot take the traffic of the peak at the size the problem allows',
    files: { 'search_service.py': swap(swap(swap(SEARCH, '    results = cache("search_cache")\n', ''), '    hit = results.get(cache_key)\n    if hit is not None:\n        return hit\n', ''), '    results.set(cache_key, result)\n', '').replace('from katta import db, cache', 'from katta import db') },
    canvas: (c) => { c.nodes = c.nodes.filter((n) => n.id !== 'rc'); c.edges = c.edges.filter((e) => e.to !== 'rc') },
    expect: { verdict: "Doesn't Scale", test: 'peak' },
    atCaps: true,
  },
  {
    id: 'one-cache-node',
    why: 'a cache of one node is a single point of failure: the search has no path when it is lost',
    canvas: (c) => { node1(c, 'rc').props = { nodes: 1 } },
    expect: { verdict: 'Not Fault Tolerant', test: 'one-down' },
  },
  {
    // Why the judge is changed here: the generic rush-hour test (3 x the peak) already stops any search engine that cannot also take a cache losing a node, because a
    // cold cache costs the engine about 5 x the misses and the rush about 3 x. A problem that knows its lunch rush is only 2 x may say so (JUDGE.md 8.9), and then the
    // two-node engine passes every snapshot test (peak, 2 x rush, headroom, one down, one zone down) and only the timeline shows what the loss does to it.
    id: 'cache-node-loss-takes-the-engine-down',
    why: 'the search engine is sized for the traffic with the cache working; when one cache node dies its keys are cold, the misses go to the two-node engine and it is over 100 % busy',
    judge: (j) => { j.generic = { ...(j.generic || {}), scale: { rush: 2 } } },
    canvas: (c) => { node1(c, 'index').props = { nodes: 2 } },
    expect: { verdict: 'Not Fault Tolerant', test: 'part-dies' },
  },
  {
    id: 'missing-arrow',
    why: 'the search service reads the index but the canvas has no arrow to it',
    canvas: (c) => { dropEdge(c, 's1', 'index'); dropEdge(c, 's2', 'index') },
    expect: { verdict: 'Wiring Error' },
  },
]

// hidden tests no wrong design above is stopped by, each with the reason (the calibration test checks this list is exact)
const UNGUARDED = {
  'reopened-shows-again': 'a guard for a design that forgets the open flag when the restaurant reopens; the same flag is already tripped by closed-restaurants-shown',
}

// the kinds of generic test (JUDGE.md 8.9) no wrong design above is stopped by, each with the reason; same exactness check as UNGUARDED
const UNGUARDED_GENERIC = {
  restart: 'only a design whose state lives in the service itself loses a listing at a restart, and two copies already fail it on the first search (see listings-in-a-python-dict)',
  cacheFlush: 'only a design that keeps listings in the cache loses them when it is emptied, which a design with this contract (search in a cache of answers) cannot do without a store',
  retry: 'list_restaurant replaces everything and set_open sets a flag, so a repeat cannot be told from the first call by any sensible design; the test keeps the rule on the page',
}

module.exports = { UNGUARDED, UNGUARDED_GENERIC, slug: SLUG, lookup, canvas, files, SOURCES, WRONG, startingFiles: (judge) => templateFiles(judge, files(), (name) => KINDS[name]), swap, node: node1 }
