// Calibration designs for content/judges/image-serving.json (JUDGE.md 8.4): a reference design, the starting design and wrong designs
// Why this file exists: same as orderStatus.js; the judge file's tests and caps are measured against real designs, so a known-right design is Accepted and
// each known mistake gets exactly its verdict and test. The wrong designs are test code, never served; the reference is the one design that is (content/solutions).
const path = require('path')
const { loadComponents } = require('../../services/componentStore')
const { templateFiles, loadSolution } = require('./kit')

const lookup = loadComponents(path.join(__dirname, '..', '..', '..', 'content', 'components.json')).lookup
const SLUG = 'image-serving'

const node = (id, component, extra = {}) => ({ id, component, pos: [0, 0, 0], ...extra })

// The reference design (canvas and files) is content, content/solutions/<slug>.json, because readers are shown it once they are signed in
// Why it is read from there and not written here: one source means CI keeps proving that the design readers are served is Accepted, and the wrong designs
// below are made from the very text readers see, so the two can never drift apart
const SOLUTION = loadSolution(SLUG)
const canvas = () => structuredClone(SOLUTION.canvas)
const SOURCES = SOLUTION.files.files

// the viewing side: the hot path. One cache lookup, the object storage only on a miss.
const VIEW = SOURCES['view_service.py']

// the uploading side: one name that has never been used, written once
const UPLOAD = SOURCES['upload_service.py']

const SCHEMA = SOURCES['photo_store.py']

// which template each file starts as (its part decides, JUDGE.md 3)
const KINDS = { 'view_service.py': 'service', 'upload_service.py': 'service', 'photo_store.py': 'schema', 'photo_cache.py': 'cache' }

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

// the two checks of an upload, as the reference writes them: wrong designs that are about something else keep them, so the visible size tests never stop them first
const EMPTY_CHECK = '    if not photo:\n        raise UserError("empty_photo")\n'
const SIZE_CHECK = '    if len(photo) > MAX_CHARS:\n        raise UserError("too_large")\n'

// the cache-as-the-store mistake: a photo lives only in the cache, so it is gone when the cache is emptied
const CACHE_ONLY_VIEW = `from katta import cache, UserError

def get_image(image_id):
    row = cache("photo_cache").get(image_id)
    if row is None:
        raise UserError("not_found")
    return {"id": row["id"], "restaurant_id": row["restaurant_id"], "photo": row["photo"]}
`
const CACHE_ONLY_UPLOAD = `from katta import cache, new_id, UserError

MAX_CHARS = 10_000

def upload_image(restaurant_id, photo):
${EMPTY_CHECK}${SIZE_CHECK}    image_id = new_id()[3:]
    cache("photo_cache").set(image_id, {"id": image_id, "restaurant_id": restaurant_id, "photo": photo}, ttl=100000)
    return {"id": image_id, "restaurant_id": restaurant_id}
`

// the viewing side with no cache at all: every view reads the object storage
const NO_CACHE_VIEW = `from katta import db, UserError


def get_image(image_id):
    row = db("photo_store").Photos.get(image_id)
    if row is None:
        raise UserError("not_found")
    return {"id": row["id"], "restaurant_id": row["restaurant_id"], "photo": row["photo"]}
`

// the reference's try / except blocks of the viewing side, named so a wrong design removes exactly one of them
const READ_GUARD = '    try:\n        row = photos.get(image_id)\n    except (Unavailable, Timeout):\n        # the cache is only a shortcut: when it does not answer, the store still has the photo, so this view goes on as a miss\n        row = None\n'
const FILL_GUARD = '        try:\n            # a photo never changes, so whatever is cached is never stale and the cache\'s own lifetime is the only limit\n            photos.set(image_id, row)\n        except (Unavailable, Timeout):\n            # the customer is served all the same; the next view tries to keep the photo again\n            pass\n'

// the viewing side that treats the cache as always there: a cache that does not answer ends the view with an error
const NO_FALLBACK_VIEW = swap(swap(swap(VIEW, READ_GUARD, '    row = photos.get(image_id)\n'), FILL_GUARD, '        photos.set(image_id, row)\n'), ', Unavailable, Timeout', '')

// the viewing side that goes on without the cache when a read fails, but not when the fill after the read fails
const FILL_NOT_CAUGHT_VIEW = swap(VIEW, FILL_GUARD, '        photos.set(image_id, row)\n')

// an upload that also keeps the photo in the cache (write-through) and does not expect the cache to fail: the photo is stored, then the upload ends in an error
const CACHE_WRITE_NOT_CAUGHT_UPLOAD = swap(swap(UPLOAD, 'from katta import db, new_id, UserError', 'from katta import db, cache, new_id, UserError'), '    return {"id": image_id, "restaurant_id": restaurant_id}\n', '    cache("photo_cache").set(image_id, {"id": image_id, "restaurant_id": restaurant_id, "photo": photo})\n    return {"id": image_id, "restaurant_id": restaurant_id}\n')

// the upload that takes its name from a counter kept in the cache: both copies share it, but an emptied cache starts it again at 1 and the first photo's name is handed out twice
const CACHE_COUNTER_UPLOAD = swap(swap(UPLOAD, 'from katta import db, new_id, UserError', 'from katta import db, cache, UserError'), '    image_id = new_id()[3:]\n', '    counter = cache("photo_cache")\n    number = (counter.get("next_id") or 0) + 1\n    counter.set("next_id", number, ttl=100000)\n    image_id = "p" + str(number)\n')

// an upload that keeps the photo with its ends trimmed, as a careless clean-up of the input would: the photo no longer comes back as uploaded
const TRIMMED_UPLOAD = swap(UPLOAD, '    image_id = new_id()[3:]\n', '    photo = photo.strip()\n    image_id = new_id()[3:]\n')

// an upload that answers a too-large photo with the wrong status (400, not 413): written as a route, so its status is its own to choose
const WRONG_STATUS_UPLOAD = `from katta import db, new_id, app, HTTPException

MAX_CHARS = 10_000


@app.post("/restaurants/{restaurant_id}/images")
def make_image(restaurant_id, photo):
    if not photo:
        raise HTTPException(400, "empty_photo")
    if len(photo) > MAX_CHARS:
        # 400 is "your request is bad"; the contract says 413, "too large", and a client may treat the two differently
        raise HTTPException(400, "too_large")
    image_id = new_id()[3:]
    db("photo_store").Photos.put({"id": image_id, "restaurant_id": restaurant_id, "photo": photo})
    return {"id": image_id, "restaurant_id": restaurant_id}
`

// ---- correct designs: each differs from the reference in a way a real engineer would choose ----

// (b) counter names, the photos kept in a SQL database: object storage has only put and get, so a counter that two servers share needs a database with
// update_if. One database holds the photos and the counter row; a counter is moved with a compare-and-set so two servers never take the same number
const COUNTER_SCHEMA = `from katta import Table, key


class Photos(Table):
    # the name is the key: every view is one lookup by it, and a repeated name is refused instead of replacing a photo
    id: str = key()
    restaurant_id: str
    photo: str


class Counters(Table):
    # one row, named "photos": how many names have been handed out
    name: str = key()
    value: int
`
const COUNTER_UPLOAD = `from katta import db, UserError, DuplicateKeyError

MAX_CHARS = 10_000
# 62 characters that are safe in a URL path, so a name needs no escaping
DIGITS = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
# the first name is 10 million in base 62, so names start at five characters and never at one
FIRST = 10_000_000


# a counter value written in base 62: short names that never repeat while the counter only goes up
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
        row = counters.get("photos")
        if row is None:
            try:
                counters.insert({"name": "photos", "value": 1})
                return 1
            except DuplicateKeyError:
                continue
        if counters.update_if("photos", expect={"value": row["value"]}, value=row["value"] + 1):
            return row["value"] + 1


def upload_image(restaurant_id, photo):
    # refused before a number is taken, so a refused photo costs no name
    if not photo:
        raise UserError("empty_photo")
    if len(photo) > MAX_CHARS:
        raise UserError("too_large")
    store = db("photos_db")
    image_id = _base62(FIRST + _next_number(store.Counters))
    store.Photos.insert({"id": image_id, "restaurant_id": restaurant_id, "photo": photo})
    return {"id": image_id, "restaurant_id": restaurant_id}
`
// the view of (b) reads the same table under its new file name
const COUNTER_VIEW = swap(VIEW, 'db("photo_store")', 'db("photos_db")')
// the canvas of (b): the object storage becomes a SQL database with a replica, and its schema file is the new one
const counterCanvas = (c) => { const s = node1(c, 'store'); s.component = 'sql-database'; s.props = { replicas: 1 }; s.file = 'photos_db.py' }

// (c) one server for both endpoints, written as folders with a helper file, and a write-through cache: an upload puts the photo in the cache as well as the store
const SERVER_RULES = `from katta import new_id, HTTPException

MAX_CHARS = 10_000


def check_photo(photo):
    # one place for the rules of a photo, so a route cannot forget one
    if not photo:
        raise HTTPException(400, "empty_photo")
    if len(photo) > MAX_CHARS:
        raise HTTPException(413, "too_large")


def new_name():
    # a long name from the generator (48 bits), as the reference makes it: with this many bits two uploads never share one, so no read of the store is spent on a check
    return new_id()[3:]
`
const SERVER_ROUTES = `from katta import db, cache, app, HTTPException, Unavailable, Timeout
from .rules import check_photo, new_name


@app.post("/restaurants/{restaurant_id}/images")
def upload(restaurant_id, photo):
    check_photo(photo)
    photos = db("photo_store").Photos
    image_id = new_name()
    row = {"id": image_id, "restaurant_id": restaurant_id, "photo": photo}
    photos.put(row)
    try:
        # write-through: the photo that was just uploaded is the one most likely to be viewed next
        cache("photo_cache").set(image_id, row)
    except (Unavailable, Timeout):
        # the photo is safe in the store, so a cache that does not answer does not fail the upload
        pass
    return {"id": image_id, "restaurant_id": restaurant_id}


@app.get("/images/{image_id}")
def view(image_id):
    cached = cache("photo_cache")
    try:
        row = cached.get(image_id)
    except (Unavailable, Timeout):
        # the cache is a shortcut: when it does not answer, the view goes on as a miss
        row = None
    if row is None:
        row = db("photo_store").Photos.get(image_id)
        if row is None:
            raise HTTPException(404, "not_found")
        try:
            cached.set(image_id, row)
        except (Unavailable, Timeout):
            pass
    return {"id": row["id"], "restaurant_id": row["restaurant_id"], "photo": row["photo"]}
`
// the canvas of (c): the same CDN, zones, cache and store, with one kind of server in each zone
// 30 + 30 (the caps' 60): the same servers also take the uploads, whose write and cache fill need more room than the reference's 24 + 24 view servers leave at 3 x the peak
const serverCanvas = (c) => {
  const keep = new Set(['viewer', 'owner', 'cdn', 'lb', 'store', 'pc'])
  c.nodes = c.nodes.filter((n) => keep.has(n.id))
  node1(c, 'store').file = 'photo_store/tables.py'
  node1(c, 'pc').file = 'photo_cache/cache.py'
  c.nodes.push(node('s1', 'server', { pos: [30, 0, 4], parent: 'za', props: { instances: 30 }, file: 'image_server/routes.py' }), node('s2', 'server', { pos: [30, 0, 20], parent: 'zb', props: { instances: 30 }, file: 'image_server/routes.py' }))
  c.edges = c.edges.filter((e) => keep.has(e.from) && keep.has(e.to))
  for (const s of ['s1', 's2']) c.edges.push({ from: 'lb', to: s }, { from: s, to: 'pc' }, { from: s, to: 'store' })
}
// the upload servers also reach the cache, for the designs whose upload uses it
const uploadsUseCache = (c) => { c.edges.push({ from: 'u1', to: 'pc' }, { from: 'u2', to: 'pc' }) }

// Designs that must be Accepted with every test passed, and with no hint but the ones an entry names (the judge never forces one answer).
// Each file list is the change from the reference: files given are replaced or added, null removes one. The correct-designs test runs each one the way it runs the reference.
const CORRECT = [
  {
    id: 'reference',
    why: 'the reference: long random names, cache-aside, both size checks before the write, a CDN in front, and a cache that is only a shortcut',
    files: {},
  },
  {
    id: 'counter-names-in-a-database',
    why: 'names come from a counter row in a SQL database (base 62), moved with update_if, and the photos are kept in that database instead of object storage; the other rules are the reference\'s',
    files: { 'upload_service.py': COUNTER_UPLOAD, 'view_service.py': COUNTER_VIEW, 'photo_store.py': null, 'photos_db.py': COUNTER_SCHEMA },
    canvas: counterCanvas,
  },
  {
    id: 'one-server-write-through',
    why: 'one kind of server for both endpoints, written as folders with a helper file; an upload writes the cache as well as the store (write-through)',
    files: { 'view_service.py': null, 'upload_service.py': null, 'photo_store.py': null, 'photo_cache.py': null, 'image_server/routes.py': SERVER_ROUTES, 'image_server/rules.py': SERVER_RULES, 'photo_store/tables.py': SOURCES['photo_store.py'], 'photo_cache/cache.py': SOURCES['photo_cache.py'] },
    canvas: serverCanvas,
    // advice, not a verdict: the judge notes that one server carries both a hot read and a rare write, which is the design's own choice
    hints: ['split_candidate'],
  },
  {
    id: 'no-cdn',
    why: 'the customer app reaches the load balancer directly: a CDN is a choice (it passes requests through here and earns no credit), and the design is right without it',
    files: {},
    canvas: (c) => { c.nodes = c.nodes.filter((n) => n.id !== 'cdn'); c.edges = c.edges.filter((e) => e.from !== 'cdn' && e.to !== 'cdn'); c.edges.push({ from: 'viewer', to: 'lb' }) },
  },
]

// the cache's file with one setting changed, so a wrong cache differs from the reference in that line only
const cacheWith = (from, to) => swap(SOURCES['photo_cache.py'], from, to)

// Each wrong design is the reference with one mistake. expect is the verdict and, for a failed correctness test, the id of the test that must be named.
// atCaps: the design must still fail when every setting is raised to the judge file's caps (it is wrong by design, not by size)
const WRONG = [
  {
    id: 'small-cache',
    why: 'the cache holds 20,000 photos, a fiftieth of the 10 lakh hot ones (4 GB of the 200 GB at 200 KB each): 98 views in 100 miss, and the object storage, which the uploads share, is so busy with the misses that an upload is slower than its target already at the peak',
    files: { 'photo_cache.py': cacheWith('max_items=1_000_000', 'max_items=20_000') },
    expect: { verdict: "Doesn't Scale", test: 'peak' },
    atCaps: true,
  },
  {
    id: 'no-cache',
    why: 'every view reads the object storage, which the uploads share: it is so busy that an upload is slower than its target already at the peak (and at the rush, 3 x the peak, it would be asked for more reads a second than it answers): the cache is what keeps views off it',
    files: { 'view_service.py': NO_CACHE_VIEW },
    canvas: (c) => { c.nodes = c.nodes.filter((n) => n.id !== 'pc'); c.edges = c.edges.filter((e) => e.to !== 'pc') },
    expect: { verdict: "Doesn't Scale", test: 'peak' },
    atCaps: true,
  },
  {
    id: 'cache-expires-in-seconds',
    why: 'the cache forgets a photo after 30 seconds, though nothing ever changes and the same photos are viewed again all day: almost every view misses and reaches the object storage, and an upload is slower than its target already at the peak',
    files: { 'photo_cache.py': cacheWith('ttl_seconds=3600', 'ttl_seconds=30') },
    expect: { verdict: "Doesn't Scale", test: 'peak' },
    atCaps: true,
  },
  {
    id: 'one-small-view-server',
    why: 'one instance of the viewing service cannot take the peak',
    canvas: (c) => { for (const e of [['lb', 'v2'], ['v2', 'pc'], ['v2', 'store']]) dropEdge(c, e[0], e[1]); c.nodes = c.nodes.filter((n) => n.id !== 'v2'); node1(c, 'v1').props = { instances: 1 } },
    expect: { verdict: "Doesn't Scale", test: 'peak' },
  },
  {
    id: 'tight-servers',
    why: '17 + 17 view servers keep up at the peak but are 86 % busy at the rush (3 x the peak): queueing pushes a view past its 160 ms (24 + 24 are 61 % busy and hold)',
    canvas: (c) => { for (const id of ['v1', 'v2']) node1(c, id).props = { instances: 17 } },
    expect: { verdict: "Doesn't Scale", test: 'rush-hour' },
  },
  {
    id: 'all-servers-in-one-zone',
    why: 'every server sits in zone A, so when that zone is lost no view or upload can be answered, though the cache and the storage behind them are fine',
    canvas: (c) => { for (const id of ['v2', 'u2']) node1(c, id).parent = 'za' },
    expect: { verdict: 'Not Fault Tolerant', test: 'zone-down' },
  },
  {
    id: 'names-from-a-tiny-space',
    why: 'a name is two hex characters (256 of them), so within forty uploads two share a name, and the later photo replaces the earlier',
    files: { 'upload_service.py': swap(UPLOAD, 'new_id()[3:]', 'new_id()[3:5]') },
    expect: { verdict: 'Wrong Answer', test: 'names-never-repeat' },
  },
  {
    id: 'name-made-from-the-restaurant',
    why: 'the photo is named after the restaurant, so a restaurant\'s new photo replaces its old one under the same name, and the old name (which anyone may hold, and a cache may keep for a day) shows a different photo',
    files: { 'upload_service.py': swap(UPLOAD, 'new_id()[3:]', 'restaurant_id') },
    expect: { verdict: 'Wrong Answer', test: 'a-new-photo-gets-a-new-name' },
  },
  {
    id: 'names-counted-in-a-python-variable',
    why: 'the next name is a counter kept in the service: it runs as two copies (one a zone), so both hand out the same names, and the second photo replaces the first',
    files: { 'upload_service.py': swap(swap(UPLOAD, 'from katta import db, new_id, UserError\n', 'from katta import db, UserError\n\nNEXT = [0]\n'), '    image_id = new_id()[3:]\n', '    NEXT[0] += 1\n    image_id = "p" + str(NEXT[0])\n') },
    expect: { verdict: 'Wrong Answer', test: 'two-photos-stay-apart' },
  },
  {
    id: 'name-counter-kept-in-the-cache',
    why: 'the next name is a counter kept in the cache: both copies share it, but an emptied cache starts it again at 1, and the first photo\'s name is handed out a second time (its photo is replaced)',
    files: { 'upload_service.py': CACHE_COUNTER_UPLOAD },
    canvas: uploadsUseCache,
    expect: { verdict: 'Wrong Answer', test: 'names-stay-unique-after-the-cache-is-emptied' },
  },
  {
    id: 'photos-only-in-the-cache',
    why: 'the cache is used as the store, so an uploaded photo is gone when the cache is emptied',
    files: { 'view_service.py': CACHE_ONLY_VIEW, 'upload_service.py': CACHE_ONLY_UPLOAD, 'photo_store.py': null },
    canvas: (c) => { c.nodes = c.nodes.filter((n) => n.id !== 'store'); c.edges = c.edges.filter((e) => e.from !== 'store' && e.to !== 'store'); c.edges.push({ from: 'u1', to: 'pc' }, { from: 'u2', to: 'pc' }) },
    // with no store to read, the photo is lost as soon as the cache does not answer: the visible cache-timeout test stops it before the hidden test of an emptied cache runs
    expect: { verdict: 'Runtime Error', test: 'view-while-the-cache-times-out' },
  },
  {
    id: 'large-photo-cut-short',
    why: 'the photo is stored in a short field: only its first 1,000 characters are kept, so a large photo comes back cut',
    files: { 'upload_service.py': swap(UPLOAD, '"photo": photo}', '"photo": photo[:1000]}') },
    expect: { verdict: 'Wrong Answer', test: 'a-large-photo-comes-back-whole' },
  },
  {
    id: 'size-limit-not-enforced',
    why: 'the upload never checks the size, so a photo of any length is stored and cached, and the 200 KB the store and the cache were sized for means nothing',
    files: { 'upload_service.py': swap(UPLOAD, SIZE_CHECK, '') },
    expect: { verdict: 'Wrong Answer', test: 'too-large-photo-is-refused' },
  },
  {
    id: 'empty-photo-accepted',
    why: 'the upload never checks for an empty photo, so an empty photo takes a name and views as nothing',
    files: { 'upload_service.py': swap(UPLOAD, EMPTY_CHECK, '') },
    expect: { verdict: 'Wrong Answer', test: 'empty-photo-is-refused' },
  },
  {
    id: 'too-large-answered-with-400',
    why: 'the size is checked, but the answer carries the status 400 and not the 413 the contract lists, so a client cannot tell "too large" from any other bad request',
    files: { 'upload_service.py': WRONG_STATUS_UPLOAD },
    expect: { verdict: 'Wrong Answer', test: 'too-large-photo-is-refused' },
  },
  {
    id: 'limit-one-too-low',
    why: 'the check refuses a photo of exactly 10,000 characters (>= and not >), so the largest photo the problem allows is refused',
    files: { 'upload_service.py': swap(UPLOAD, 'len(photo) > MAX_CHARS', 'len(photo) >= MAX_CHARS') },
    expect: { verdict: 'Wrong Answer', test: 'a-large-photo-comes-back-whole' },
  },
  {
    id: 'photo-trimmed',
    why: 'the photo is trimmed at both ends before it is stored, as a careless clean-up of the input would, so it does not come back exactly as uploaded',
    files: { 'upload_service.py': TRIMMED_UPLOAD },
    expect: { verdict: 'Wrong Answer', test: 'a-photo-comes-back-exactly' },
  },
  {
    id: 'no-fallback-when-the-cache-is-down',
    why: 'the view treats the cache as always there: when it does not answer, the view ends in an error although the photo is in the store',
    files: { 'view_service.py': NO_FALLBACK_VIEW },
    expect: { verdict: 'Runtime Error', test: 'view-while-the-cache-times-out', message: 'while photo_cache timed out on cache.get, GET /images/' },
  },
  {
    id: 'cache-fill-failure-not-caught',
    why: 'the view survives a failed cache read but not the failed write that keeps the photo for the next view, so a cache that is down for a few calls fails the view after all',
    files: { 'view_service.py': FILL_NOT_CAUGHT_VIEW },
    expect: { verdict: 'Wrong Answer', test: 'view-while-the-cache-is-down' },
  },
  {
    id: 'cache-write-not-caught',
    why: 'the upload also writes the photo into the cache and does not expect that to fail: with the cache down the photo is stored but the upload answers an error, and a retry would make a second photo',
    files: { 'upload_service.py': CACHE_WRITE_NOT_CAUGHT_UPLOAD },
    canvas: uploadsUseCache,
    expect: { verdict: 'Wrong Answer', test: 'upload-while-the-cache-is-down' },
  },
  {
    id: 'missing-view-wiring',
    why: 'the viewing service reads the cache but the canvas has no arrow to it',
    canvas: (c) => { dropEdge(c, 'v1', 'pc'); dropEdge(c, 'v2', 'pc') },
    expect: { verdict: 'Wiring Error' },
  },
]

// hidden tests no wrong design above is stopped by, each with the reason (the calibration test checks this list is exact)
const UNGUARDED = {
  'a-photo-views-after-the-cache-is-emptied': 'the one design it was written for keeps photos only in the cache and has no store to fall back on, so the visible cache-timeout test (a Runtime Error) stops it first; a design that survived a timeout and still kept photos only in the cache would meet this test',
}

// the kinds of generic test (JUDGE.md 8.9) no wrong design above is stopped by, each with the reason; same exactness check as UNGUARDED
const UNGUARDED_GENERIC = {
  restart: 'only a design whose state lives in the service itself loses a photo at a restart, and two copies already fail it on the first view (photos uploaded on one copy are viewed on the other)',
  cacheFlush: 'only a design that keeps photos in the cache loses them when it is emptied, and the one wrong design that does (photos-only-in-the-cache) has no store, so the visible cache-timeout test stops it before any hidden or generic test runs',
}

module.exports = { CORRECT, UNGUARDED, UNGUARDED_GENERIC, slug: SLUG, lookup, canvas, files, SOURCES, WRONG, startingFiles: (judge) => templateFiles(judge, files(), (name) => KINDS[name]), swap, node: node1 }
