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

// the search side: the hot path. One cache lookup; on a miss one engine query, the matches merged by restaurant, ranked and kept
const SEARCH = SOURCES['search_service.py']

// the listing side: a listing replaces everything the restaurant had listed, an open or close sets one flag on its rows
const LISTING = SOURCES['listing_service.py']

const SCHEMA = SOURCES['listings_index.py']

// pieces of the reference's own text, cut out so a wrong design removes or changes exactly one of them
// Why they are sliced and not retyped: if the reference's wording changes, these still match it, or swap() fails loudly here and not quietly in a verdict
const cut = (text, from, to) => {
  const a = text.indexOf(from)
  const b = text.indexOf(to, a)
  if (a < 0 || b < 0) throw new Error(`calibration bug: ${JSON.stringify(from)} .. ${JSON.stringify(to)} is not in the text`)
  return text.slice(a, b)
}
const QUERY_CHECK = cut(SEARCH, '    # refused before any lookup', '    results = cache(')
const READ_GUARD = cut(SEARCH, '    try:\n        hit = results.get', '    if hit is not None')
const FILL_GUARD = cut(SEARCH, '    try:\n        # kept for the cache file', '    return result')
const KEY_LINE = '    cache_key = term + "\\n" + area\n'
const ETA_CHECK = '    if eta_minutes < 1:\n        raise UserError("invalid_eta")\n'
const MENU_CHECK = '    if not menu:\n        raise UserError("empty_menu")\n'
// the listing's checks and the building of its menu, which sit before the first read and write: a wrong design moves them after the delete
const LISTING_CHECKS = cut(LISTING, '    # both checks', '    listings = db(')
const RETURN_LIST = '    return {"restaurant_id": restaurant_id, "dishes": len(menu), "is_open": is_open}\n'
const SET_OPEN = LISTING.slice(LISTING.indexOf('def set_open'))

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


// the no-cache mistake: every search goes to the engine; the search service has no cache part, so the arrows to it go too
const NO_CACHE_SEARCH = swap(swap(swap(swap(SEARCH, 'from katta import db, cache, UserError, Unavailable, Timeout', 'from katta import db, UserError'), '    results = cache("search_cache")\n', ''),
  cut(SEARCH, '    # the area is part of the key', '    rows = db('), ''), FILL_GUARD, '')

// the Python-variable mistake: the open flag is also kept in a dict inside the listing service, which runs as two copies (one in each zone)
const DICT_LISTING = swap(swap(swap(LISTING, 'def list_restaurant', 'KNOWN = {}\n\n\ndef list_restaurant'), RETURN_LIST, '    KNOWN[restaurant_id] = is_open\n' + RETURN_LIST), '    if not rows:\n', '    if restaurant_id not in KNOWN:\n')

// the same search written as a route that answers the empty query with 422, not the 400 the contract lists: written as a route, so its status is its own to choose
const WRONG_STATUS_SEARCH = swap(swap(swap(SEARCH, 'from katta import db, cache, UserError, Unavailable, Timeout', 'from katta import db, cache, app, HTTPException, Unavailable, Timeout'), 'def search(query, area):', '@app.get("/restaurants/search")\ndef search(query, area):'),
  'raise UserError("empty_query")', '# 422 is "I understood but cannot process it"; the contract says 400, "a bad request", and a client may treat the two differently\n        raise HTTPException(422, "empty_query")')
// the same open or close written as a route that answers an unknown restaurant with 400, not the 404 the contract lists
const WRONG_STATUS_LISTING = swap(swap(swap(LISTING, 'from katta import db, UserError', 'from katta import db, UserError, app, HTTPException'), 'def set_open(', '@app.put("/restaurants/{restaurant_id}/open")\ndef set_open('),
  'raise UserError("unknown_restaurant")', '# 400 says the request was wrong; the restaurant is simply not there, which the contract says is 404\n        raise HTTPException(400, "unknown_restaurant")')

// the mistake of checking after the delete: the checks and the menu move below the loop that removes the old listing, so a refused listing has already emptied it
const CHECK_AFTER_DELETE_LISTING = swap(swap(LISTING, LISTING_CHECKS, ''), '        listings.delete(row["id"])\n', '        listings.delete(row["id"])\n    # too late: the old rows are already gone, so a refused listing has removed the restaurant from every search\n' + LISTING_CHECKS.replace(/^    # both checks[^\n]*\n[^\n]*\n/, ''))

// a listing that only adds: rows already there are left alone, so a dish taken off the menu stays searchable
const ONLY_ADDS_LISTING = swap(swap(LISTING, '    for row in old:\n        listings.delete(row["id"])\n', ''), '    for row_id, (term, kind) in rows.items():\n', '    for row_id, (term, kind) in rows.items():\n        if listings.get(row_id) is not None:\n            continue\n')

// a listing that keeps the rows of the dishes that stay, as the first listing made them: the dishes taken off are deleted and the new ones added, but the name, the
// delivery time and the area of a dish that stays are never updated
const KEEPS_FIRST_DETAILS_LISTING = `from katta import db, UserError


# a listing that deletes the dishes taken off the menu and adds the new ones, and leaves the rows of dishes that stay alone
def list_restaurant(restaurant_id, name, area, eta_minutes, dishes):
    if eta_minutes < 1:
        raise UserError("invalid_eta")
    menu = []
    for dish in dishes:
        whole = " ".join(dish.lower().split())
        if whole and whole not in menu:
            menu.append(whole)
    if not menu:
        raise UserError("empty_menu")
    listings = db("listings_index").Listings
    old = listings.find(restaurant_id=restaurant_id)
    is_open = old[0]["is_open"] if old else True
    rows = {}
    for whole in menu:
        rows[restaurant_id + "/dish/" + whole] = (whole, "dish")
        for word in whole.split():
            rows.setdefault(restaurant_id + "/word/" + word, (word, "word"))
    for row in old:
        if row["id"] not in rows:
            listings.delete(row["id"])
    for row_id, (term, kind) in rows.items():
        # a row that is there already is left as the first listing made it, so a new name, time or area does not reach the dishes that stay
        if listings.get(row_id) is not None:
            continue
        listings.insert({"id": row_id, "restaurant_id": restaurant_id, "term": term, "kind": kind, "area": area,
                         "name": name, "eta_minutes": eta_minutes, "is_open": is_open})
    return {"restaurant_id": restaurant_id, "dishes": len(menu), "is_open": is_open}


${SET_OPEN}`

// ---------- correct designs that differ from the reference (JUDGE.md 8.4)

// (b) one row for each restaurant and term, with its rank worked out when the menu is listed: a search finds each restaurant once and has nothing to merge
const RANKED_SCHEMA = `from katta import Table, key, index


class Listings(Table):
    # one row for each restaurant and each thing a customer can type, so one search finds a restaurant at most once
    id: str = key()
    term: str = index()
    area: str = index()
    restaurant_id: str = index()
    # 1 when the term is a whole dish of the restaurant, 0 when it is only a word of a dish: worked out once, when the menu is listed, and not on every search
    whole: int
    name: str
    eta_minutes: int
    is_open: bool
`
const RANKED_LISTING = `from katta import db, UserError


# a listing replaces everything the restaurant had: a delete and one row for each restaurant and term
def list_restaurant(restaurant_id, name, area, eta_minutes, dishes):
    # both checks come before anything is written: the delete below cannot be undone (a delivery time of 1 minute is valid, below 1 is not)
    if eta_minutes < 1:
        raise UserError("invalid_eta")
    wholes = {" ".join(dish.lower().split()) for dish in dishes} - {""}
    if not wholes:
        raise UserError("empty_menu")
    listings = db("listings_index").Listings
    old = listings.find(restaurant_id=restaurant_id)
    # a closed restaurant stays closed when it lists a new menu; a first listing starts open
    is_open = old[0]["is_open"] if old else True
    for row in old:
        listings.delete(row["id"])
    # a word is rank 0, then a term that is a whole dish is set to 1 even when it is also a word of another dish
    ranks = {word: 0 for whole in wholes for word in whole.split()}
    for whole in wholes:
        ranks[whole] = 1
    for term, rank in ranks.items():
        listings.insert({"id": restaurant_id + "/" + term, "restaurant_id": restaurant_id, "term": term, "whole": rank, "area": area,
                         "name": name, "eta_minutes": eta_minutes, "is_open": is_open})
    return {"restaurant_id": restaurant_id, "dishes": len(wholes), "is_open": is_open}


# one flag on every row of the restaurant; a row already as asked is not written again
def set_open(restaurant_id, is_open):
    listings = db("listings_index").Listings
    rows = listings.find(restaurant_id=restaurant_id)
    if not rows:
        raise UserError("unknown_restaurant")
    for row in rows:
        if row["is_open"] != is_open:
            listings.update(row["id"], is_open=is_open)
    # the rows of whole dishes are the dishes: a dish and a word of another dish with the same text is one row, ranked 1
    return {"restaurant_id": restaurant_id, "dishes": len([r for r in rows if r["whole"] == 1]), "is_open": is_open}
`
// the search of (b): the reference's text with the merging and ranking of its matches replaced by one sort of the rows
const RANKED_SEARCH = swap(SEARCH, cut(SEARCH, '    # one restaurant may match twice', '    result = {'), `    # a restaurant has one row for each term, so there is nothing to merge; the rank was stored when the menu was listed
    ranked = sorted(rows, key=lambda r: (-r["whole"], r["eta_minutes"], r["name"], r["restaurant_id"]))
`).replace('"results": [m[1] for m in ranked]', '"results": [{"restaurant_id": r["restaurant_id"], "name": r["name"], "eta_minutes": r["eta_minutes"]} for r in ranked]')

// (c) one kind of server for all three endpoints, written as folders with a helper file, served as routes with the contract's statuses
const SITE_RULES = `def normalise(text):
    # one place for "capitals and extra spaces do not matter", used for the words searched and for every dish listed
    return " ".join(text.lower().split())


def menu_of(dishes):
    # the dishes as the search sees them: normalised, blank ones dropped, a dish sent twice kept once, in the order sent
    menu = []
    for dish in dishes:
        whole = normalise(dish)
        if whole and whole not in menu:
            menu.append(whole)
    return menu


def rows_of(restaurant_id, menu):
    # one row for each thing a customer can type: a whole dish and each word of it (a word that is also a dish of its own stays a dish row)
    rows = {}
    for whole in menu:
        rows[restaurant_id + "/dish/" + whole] = (whole, "dish")
    for whole in menu:
        for word in whole.split():
            rows.setdefault(restaurant_id + "/word/" + word, (word, "word"))
    return rows


def rank_key(match):
    # a whole-dish match first, then the soonest delivery, then the name and the id so equal times always keep one order
    return (-match["score"], match["eta_minutes"], match["name"], match["restaurant_id"])
`
const SITE_ROUTES = `from katta import db, cache, app, HTTPException, Unavailable, Timeout
from .rules import normalise, menu_of, rows_of, rank_key


# the search endpoint: the hot path, one cache lookup and the engine only on a miss
@app.get("/restaurants/search")
def find_restaurants(query, area):
    term = normalise(query)
    if not term:
        # 400 as the contract lists, before any lookup
        raise HTTPException(400, "empty_query")
    results = cache("search_cache")
    key = term + "\\n" + area
    try:
        found = results.get(key)
    except (Unavailable, Timeout):
        # the cache is a shortcut: when it does not answer, the search goes on as a miss
        found = None
    if found is not None:
        return found
    best = {}
    for row in db("listings_index").Listings.find(term=term, area=area, is_open=True):
        score = 2 if row["kind"] == "dish" else 1
        if row["restaurant_id"] not in best or score > best[row["restaurant_id"]]["score"]:
            best[row["restaurant_id"]] = {"score": score, "restaurant_id": row["restaurant_id"], "name": row["name"], "eta_minutes": row["eta_minutes"]}
    found = {"query": term, "area": area, "results": [{k: m[k] for k in ("restaurant_id", "name", "eta_minutes")} for m in sorted(best.values(), key=rank_key)]}
    try:
        results.set(key, found)
    except (Unavailable, Timeout):
        # the customer is served all the same; the next search tries to keep the answer again
        pass
    return found


# the listing endpoint: replaces everything the restaurant had, refused before anything is touched
@app.put("/restaurants/{restaurant_id}")
def put_restaurant(restaurant_id, name, area, eta_minutes, dishes):
    # both checks first: the delete below cannot be undone
    if eta_minutes < 1:
        raise HTTPException(400, "invalid_eta")
    menu = menu_of(dishes)
    if not menu:
        raise HTTPException(400, "empty_menu")
    listings = db("listings_index").Listings
    old = listings.find(restaurant_id=restaurant_id)
    is_open = old[0]["is_open"] if old else True
    for row in old:
        listings.delete(row["id"])
    for row_id, (term, kind) in rows_of(restaurant_id, menu).items():
        listings.insert({"id": row_id, "restaurant_id": restaurant_id, "term": term, "kind": kind, "area": area,
                         "name": name, "eta_minutes": eta_minutes, "is_open": is_open})
    return {"restaurant_id": restaurant_id, "dishes": len(menu), "is_open": is_open}


# the open or close endpoint: one flag on every row of the restaurant
@app.put("/restaurants/{restaurant_id}/open")
def put_open(restaurant_id, is_open):
    listings = db("listings_index").Listings
    rows = listings.find(restaurant_id=restaurant_id)
    if not rows:
        raise HTTPException(404, "unknown_restaurant")
    for row in rows:
        if row["is_open"] != is_open:
            listings.update(row["id"], is_open=is_open)
    return {"restaurant_id": restaurant_id, "dishes": len([r for r in rows if r["kind"] == "dish"]), "is_open": is_open}
`
// the canvas of (c): the same load balancer, zones, engine and cache, with one kind of server in each zone
// 20 + 20 (the caps' 40): the same servers take the search servers' reads and the listing servers' writes of the reference, in each zone
const siteCanvas = (c) => {
  const keep = new Set(['app', 'restaurants', 'lb', 'index', 'rc'])
  c.nodes = c.nodes.filter((n) => keep.has(n.id))
  node1(c, 'index').file = 'listings_index/tables.py'
  node1(c, 'rc').file = 'search_cache/cache.py'
  c.nodes.push(node('b1', 'server', { pos: [20, 0, 4], parent: 'za', props: { instances: 20 }, file: 'site_server/routes.py' }), node('b2', 'server', { pos: [20, 0, 20], parent: 'zb', props: { instances: 20 }, file: 'site_server/routes.py' }))
  c.edges = c.edges.filter((e) => keep.has(e.from) && keep.has(e.to))
  for (const s of ['b1', 'b2']) c.edges.push({ from: 'lb', to: s }, { from: s, to: 'rc' }, { from: s, to: 'index' })
}

// Designs that must be Accepted with every test passed, and with no hint but the ones an entry names (the judge never forces one answer).
// Each file list is the change from the reference: files given are replaced or added, null removes one. The correct-designs test runs each one the way it runs the reference.
const CORRECT = [
  {
    id: 'reference',
    why: 'the reference: one row for each whole dish and each word of it, a search that merges the matches by restaurant and ranks them, an answer kept for 30 seconds, two kinds of server, and a cache that is only a shortcut',
    files: {},
  },
  {
    id: 'rank-stored-in-the-row',
    why: 'one row for each restaurant and term with its rank (whole dish or word) worked out when the menu is listed, so a search has nothing to merge and sorts the rows it finds; the rules are the reference\'s',
    files: { 'listings_index.py': RANKED_SCHEMA, 'listing_service.py': RANKED_LISTING, 'search_service.py': RANKED_SEARCH },
  },
  {
    id: 'one-server-routes-in-folders',
    why: 'one kind of server for all three endpoints, written as folders with a helper file and served as routes with the contract\'s statuses; the rules are the reference\'s',
    files: { 'search_service.py': null, 'listing_service.py': null, 'listings_index.py': null, 'search_cache.py': null, 'site_server/routes.py': SITE_ROUTES, 'site_server/rules.py': SITE_RULES, 'listings_index/tables.py': SOURCES['listings_index.py'], 'search_cache/cache.py': SOURCES['search_cache.py'] },
    canvas: siteCanvas,
    // advice, not a verdict: the judge notes that one server carries both a hot read and rare writes, which is the design's own choice
    hints: ['split_candidate'],
  },
  {
    id: 'answers-kept-for-55-seconds',
    why: 'the cached answer lives 55 seconds, not 30: the page allows a minute for a change to be searchable, so any life under it is right (the judge counts 30 seconds or more as the full hit ratio)',
    files: { 'search_cache.py': swap(SOURCES['search_cache.py'], 'ttl_seconds=30', 'ttl_seconds=55') },
  },
]

// ---------- wrong designs

// Each wrong design is the reference with one mistake. expect is the verdict and, for a failed correctness test, the id of the test that must be named.
// atCaps: the design must still fail when every setting is raised to the judge file's caps (it is wrong by design, not by size)
const WRONG = [
  {
    id: 'listings-in-a-python-dict',
    why: 'listings kept in a module-level dict: two copies of the service each have their own, so what one stored the other cannot find',
    files: { 'listing_service.py': DICT_LISTING },
    expect: { verdict: 'Wrong Answer', test: 'closed-restaurants-are-hidden' },
  },
  {
    id: 'state-on-an-imported-class',
    why: 'listings kept as an attribute of an imported class, which every copy would share and a restart would not clear',
    files: { 'listing_service.py': swap(swap(LISTING, 'from katta import', 'from collections import Counter\nfrom katta import'), RETURN_LIST, '    Counter.listed = {restaurant_id: dishes}\n' + RETURN_LIST) },
    expect: { verdict: 'Compile Error' },
  },
  {
    id: 'state-through-an-alias',
    why: 'the same through an alias (C = Counter), which the compile-time check cannot see, so the runtime guard has to stop it',
    files: { 'listing_service.py': swap(swap(LISTING, 'from katta import', 'from collections import Counter\nfrom katta import'), RETURN_LIST, '    C = Counter\n    C.listed = {restaurant_id: dishes}\n' + RETURN_LIST) },
    expect: { verdict: 'Runtime Error', test: 'fastest-first' },
  },
  {
    id: 'ranking-ignores-delivery-time',
    why: 'results come back in the order the engine stored them, not fastest first',
    files: { 'search_service.py': swap(SEARCH, 'key=lambda m: (-m[0], m[1]["eta_minutes"], m[1]["name"], m[1]["restaurant_id"])', 'key=lambda m: -m[0]') },
    expect: { verdict: 'Wrong Answer', test: 'fastest-first' },
  },
  {
    id: 'closed-restaurants-shown',
    why: 'the search does not filter on is_open, so a closed restaurant still shows',
    files: { 'search_service.py': swap(SEARCH, 'find(term=term, area=area, is_open=True)', 'find(term=term, area=area)') },
    expect: { verdict: 'Wrong Answer', test: 'closed-restaurants-are-hidden' },
  },
  {
    id: 'only-whole-dishes-match',
    why: 'only a whole dish is indexed, so a customer who types one word of a dish ("curry") finds nothing',
    files: { 'listing_service.py': swap(LISTING, '        for word in whole.split():\n            rows.setdefault(restaurant_id + "/word/" + word, (word, "word"))\n', '') },
    expect: { verdict: 'Wrong Answer', test: 'a-word-finds-a-dish' },
  },
  {
    id: 'word-and-dish-ranked-alike',
    why: 'a word of a dish ranks like a whole dish, so the soonest delivery wins and the restaurant that sells exactly what was typed is not first',
    files: { 'search_service.py': swap(SEARCH, 'key=lambda m: (-m[0], m[1]["eta_minutes"], m[1]["name"], m[1]["restaurant_id"])', 'key=lambda m: (m[1]["eta_minutes"], m[1]["name"], m[1]["restaurant_id"])') },
    expect: { verdict: 'Wrong Answer', test: 'exact-dish-first' },
  },
  {
    id: 'equal-times-in-listing-order',
    why: 'restaurants with equal delivery times keep the order they were listed in, so two correct-looking answers can differ and a page of results jumps about',
    files: { 'search_service.py': swap(SEARCH, 'key=lambda m: (-m[0], m[1]["eta_minutes"], m[1]["name"], m[1]["restaurant_id"])', 'key=lambda m: (-m[0], m[1]["eta_minutes"])') },
    expect: { verdict: 'Wrong Answer', test: 'equal-times-are-ordered-by-name-then-id' },
  },
  {
    id: 'words-not-normalised',
    why: 'the words are used as typed, so capitals and extra spaces find nothing',
    files: { 'search_service.py': swap(swap(SEARCH, '    term = " ".join(query.lower().split())\n', '    term = query\n'), 'if not term:', 'if not query.strip():') },
    expect: { verdict: 'Wrong Answer', test: 'spaces-and-capitals' },
  },
  {
    id: 'query-echoed-as-typed',
    why: 'the answer repeats the words as the customer typed them, capitals and extra spaces included, where the page says it holds the words that were searched',
    files: { 'search_service.py': swap(SEARCH, '"query": term', '"query": query') },
    expect: { verdict: 'Wrong Answer', test: 'spaces-and-capitals' },
  },
  {
    id: 'cache-key-ignores-the-area',
    why: 'the cache key is the words only, so the answer for one area is served to another',
    files: { 'search_service.py': swap(SEARCH, KEY_LINE, '    cache_key = term\n') },
    expect: { verdict: 'Wrong Answer', test: 'area-is-part-of-the-search' },
  },
  {
    id: 'cache-lives-five-minutes',
    why: 'a cached answer lives 5 minutes, so a sold-out dish keeps showing for longer than the problem allows',
    files: { 'search_cache.py': 'from katta import Cache\n\ncache = Cache(ttl_seconds=300, eviction="lru", max_items=200_000)\n' },
    expect: { verdict: 'Wrong Answer', test: 'menu-change-searchable-in-a-minute' },
  },
  {
    id: 'old-dishes-stay-listed',
    why: 'a new listing only adds rows, so a dish taken off the menu is still found (the sold-out dish the page says must not keep showing up)',
    files: { 'listing_service.py': ONLY_ADDS_LISTING },
    expect: { verdict: 'Wrong Answer', test: 'menu-change-searchable-in-a-minute' },
  },
  {
    id: 'details-kept-from-the-first-listing',
    why: 'a new listing keeps the rows of the dishes that stay as they were, so the restaurant keeps its first name, delivery time and area for them',
    files: { 'listing_service.py': KEEPS_FIRST_DETAILS_LISTING },
    expect: { verdict: 'Wrong Answer', test: 'relisting-replaces-the-details' },
  },
  {
    id: 'reopening-ignored',
    why: 'an open or close only ever closes, so a restaurant that reopens is never shown again',
    files: { 'listing_service.py': swap(LISTING, 'if row["is_open"] != is_open:', 'if not is_open and row["is_open"]:') },
    expect: { verdict: 'Wrong Answer', test: 'reopened-shows-again' },
  },
  {
    id: 'relisting-reopens',
    why: 'a new listing always marks the restaurant open, so a restaurant that closed for the night opens again as soon as it changes its menu',
    files: { 'listing_service.py': swap(LISTING, '    is_open = old[0]["is_open"] if old else True\n', '    is_open = True\n') },
    expect: { verdict: 'Wrong Answer', test: 'a-new-menu-keeps-the-restaurant-closed' },
  },
  {
    id: 'dishes-counted-as-sent',
    why: 'the answer counts the dishes as they were sent, so one dish sent twice in other capitals counts twice',
    files: { 'listing_service.py': swap(LISTING, RETURN_LIST, '    return {"restaurant_id": restaurant_id, "dishes": len(dishes), "is_open": is_open}\n') },
    expect: { verdict: 'Wrong Answer', test: 'a-dish-listed-twice-counts-once' },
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
    files: { 'search_service.py': NO_CACHE_SEARCH, 'search_cache.py': null },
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
  {
    id: 'empty-query-answers-nothing',
    why: 'a search of nothing but spaces is looked up like any other and finds nothing, where the page says it is refused (an app that sends one has a bug the answer should show)',
    files: { 'search_service.py': swap(SEARCH, QUERY_CHECK, '') },
    expect: { verdict: 'Wrong Answer', test: 'an-empty-query-is-refused' },
  },
  {
    id: 'empty-query-answered-with-422',
    why: 'the query is checked, but the answer carries the status 422 and not the 400 the contract lists, so a client cannot tell it from any other bad request',
    files: { 'search_service.py': WRONG_STATUS_SEARCH },
    expect: { verdict: 'Wrong Answer', test: 'an-empty-query-is-refused' },
  },
  {
    id: 'menu-with-no-dish-listed',
    why: 'a restaurant with no dish is listed, so it has no rows, nothing finds it and it cannot even be closed afterwards (it is not known)',
    files: { 'listing_service.py': swap(LISTING, MENU_CHECK, '') },
    expect: { verdict: 'Wrong Answer', test: 'a-menu-with-no-dish-is-refused' },
  },
  {
    id: 'blank-dishes-are-dishes',
    why: 'the menu is checked as it was sent, not as the search sees it, so a menu of blank dishes passes the check and is listed with no rows',
    files: { 'listing_service.py': swap(LISTING, 'if not menu:', 'if not dishes:') },
    expect: { verdict: 'Wrong Answer', test: 'a-blank-dish-is-no-dish' },
  },
  {
    id: 'delivery-time-never-checked',
    why: 'the delivery time is not checked, so a restaurant that promises 0 minutes is listed and always ranks first',
    files: { 'listing_service.py': swap(LISTING, ETA_CHECK, '') },
    expect: { verdict: 'Wrong Answer', test: 'a-delivery-time-below-one-is-refused' },
  },
  {
    id: 'zero-minutes-accepted',
    why: 'the check is "below zero" and not "below one", so a delivery time of 0 minutes is listed',
    files: { 'listing_service.py': swap(LISTING, 'if eta_minutes < 1:', 'if eta_minutes < 0:') },
    expect: { verdict: 'Wrong Answer', test: 'a-delivery-time-below-one-is-refused' },
  },
  {
    id: 'one-minute-refused',
    why: 'the check is "one or less", so the shortest delivery time the page allows, 1 minute, is refused',
    files: { 'listing_service.py': swap(LISTING, 'if eta_minutes < 1:', 'if eta_minutes <= 1:') },
    expect: { verdict: 'Wrong Answer', test: 'one-minute-is-a-valid-delivery-time' },
  },
  {
    id: 'refused-listing-checked-after-the-delete',
    why: 'the checks come after the old listing is deleted, so a refused listing has already removed the restaurant from every search',
    files: { 'listing_service.py': CHECK_AFTER_DELETE_LISTING },
    expect: { verdict: 'Wrong Answer', test: 'a-refused-listing-changes-nothing' },
  },
  {
    id: 'unknown-restaurant-accepted',
    why: 'opening or closing a restaurant nobody listed answers as if it worked, so a typo in an id is never seen',
    files: { 'listing_service.py': swap(LISTING, '    if not rows:\n        raise UserError("unknown_restaurant")\n', '') },
    expect: { verdict: 'Wrong Answer', test: 'unknown-restaurant' },
  },
  {
    id: 'unknown-restaurant-answered-with-400',
    why: 'the restaurant is refused, but with the status 400 and not the 404 the contract lists, so a client cannot tell a missing restaurant from a bad request',
    files: { 'listing_service.py': WRONG_STATUS_LISTING },
    expect: { verdict: 'Wrong Answer', test: 'unknown-restaurant' },
  },
  {
    id: 'no-fallback-when-the-cache-is-down',
    why: 'the search treats the cache as always there: when it does not answer, the search ends in an error although every listing is in the engine',
    files: { 'search_service.py': swap(swap(swap(SEARCH, READ_GUARD, '    hit = results.get(cache_key)\n'), FILL_GUARD, '    results.set(cache_key, result)\n'), ', Unavailable, Timeout', '') },
    expect: { verdict: 'Runtime Error', test: 'search-while-the-cache-times-out', message: 'while search_cache timed out on cache.get, GET /restaurants/search' },
  },
  {
    id: 'cache-fill-failure-not-caught',
    why: 'the search survives a failed cache read but not the failed write that keeps the answer for the next search, so a cache that is down for a few calls fails the search after all',
    files: { 'search_service.py': swap(SEARCH, FILL_GUARD, '    results.set(cache_key, result)\n') },
    expect: { verdict: 'Wrong Answer', test: 'search-while-the-cache-is-down' },
  },
]

// hidden tests no wrong design above is stopped by, each with the reason (the calibration test checks this list is exact)
const UNGUARDED = {}

// the kinds of generic test (JUDGE.md 8.9) no wrong design above is stopped by, each with the reason; same exactness check as UNGUARDED
const UNGUARDED_GENERIC = {
  restart: 'only a design whose state lives in the service itself loses a listing at a restart, and two copies already fail it on the first search (see listings-in-a-python-dict)',
  cacheFlush: 'only a design that keeps listings in the cache loses them when it is emptied, which a design with this contract (search in a cache of answers) cannot do without a store',
  retry: 'list_restaurant replaces everything and set_open sets a flag, so a repeat cannot be told from the first call by any sensible design; the test keeps the rule on the page',
}

module.exports = { CORRECT, UNGUARDED, UNGUARDED_GENERIC, slug: SLUG, lookup, canvas, files, SOURCES, WRONG, startingFiles: (judge) => templateFiles(judge, files(), (name) => KINDS[name]), swap, node: node1 }
