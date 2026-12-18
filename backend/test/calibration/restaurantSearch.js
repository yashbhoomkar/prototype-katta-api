// Calibration designs for content/judges/restaurant-search.json (JUDGE.md 8.4): a reference design, the starting design and wrong designs
// Why this file exists: same as orderStatus.js; the judge file's tests and caps are measured against real designs. Test code: nothing here is served.
const path = require('path')
const { loadComponents } = require('../../services/componentStore')
const { templateFiles, loadSolution } = require('./kit')

const lookup = loadComponents(path.join(__dirname, '..', '..', '..', 'content', 'components.json')).lookup
const SLUG = 'restaurant-search'

const node = (id, component, extra = {}) => ({ id, component, pos: [0, 0, 0], ...extra })

// The reference design (canvas and files) is content, content/solutions/<slug>.json, because readers are shown it once they are signed in
// Why it is read from there and not written here: one source means CI keeps proving that the design readers are served is Accepted, and the wrong designs
// below are made from the very text readers see, so the two can never drift apart
const SOLUTION = loadSolution(SLUG)
const canvas = () => structuredClone(SOLUTION.canvas)
const SOURCES = SOLUTION.files.files

const SEARCH = SOURCES['search_service.py']

const LISTING = SOURCES['listing_service.py']

const SCHEMA = SOURCES['listings_index.py']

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
