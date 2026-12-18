// Calibration designs for content/judges/image-serving.json (JUDGE.md 8.4): a reference design, the starting design and wrong designs
// Why this file exists: same as orderStatus.js; the judge file's tests and caps are measured against real designs, so a known-right design is Accepted and
// each known mistake gets exactly its verdict and test. It is test code: nothing here is served to readers.
const path = require('path')
const { loadComponents } = require('../../services/componentStore')
const { templateFiles } = require('./kit')

const lookup = loadComponents(path.join(__dirname, '..', '..', '..', 'content', 'components.json')).lookup
const SLUG = 'image-serving'

const node = (id, component, extra = {}) => ({ id, component, pos: [0, 0, 0], ...extra })

// The reference canvas: customers reach the servers through a CDN and a load balancer, restaurants through the load balancer only. Two zones each hold a
// server of the viewing service and one of the uploading service; the photo cache (two nodes) and the object storage sit outside the zones, so every part on a
// request path survives losing one unit or one whole zone (JUDGE.md 5.5). Viewing and uploading are separate services because views are 49 x the uploads and the
// two grow differently. The CDN is drawn because it is the story, but the judge passes requests through it (JUDGE.md 5.5): the cache is what is graded.
const canvas = () => ({
  v: 1,
  nodes: [
    node('viewer', 'client', { app: 'customer_app' }),
    node('owner', 'client', { app: 'restaurant_app' }),
    node('cdn', 'cdn'),
    node('lb', 'load-balancer'),
    node('v1', 'server', { file: 'view_service.py', parent: 'za', props: { instances: 24 } }),
    node('v2', 'server', { file: 'view_service.py', parent: 'zb', props: { instances: 24 } }),
    node('u1', 'server', { file: 'upload_service.py', parent: 'za', props: { instances: 2 } }),
    node('u2', 'server', { file: 'upload_service.py', parent: 'zb', props: { instances: 2 } }),
    node('store', 'object-storage', { file: 'photo_store.py' }),
    node('pc', 'cache', { file: 'photo_cache.py', props: { nodes: 2 } }),
  ],
  groups: [
    { id: 'za', kind: 'zone', label: 'Zone A', pos: [0, 0, 0], size: [1, 1] },
    { id: 'zb', kind: 'zone', label: 'Zone B', pos: [0, 0, 0], size: [1, 1] },
  ],
  edges: [
    ['viewer', 'cdn'], ['cdn', 'lb'], ['owner', 'lb'], ['lb', 'v1'], ['lb', 'v2'], ['lb', 'u1'], ['lb', 'u2'],
    ['v1', 'pc'], ['v2', 'pc'], ['v1', 'store'], ['v2', 'store'], ['u1', 'store'], ['u2', 'store'],
  ].map(([from, to]) => ({ from, to })),
})

// the viewing side: the hot path. One cache lookup, the object storage only on a miss.
const VIEW = `from katta import db, cache, UserError


def get_image(image_id):
    photos = cache("photo_cache")
    row = photos.get(image_id)
    if row is None:
        # a miss: the one object-storage read of a view, then kept for the next customer who opens the same menu page
        row = db("photo_store").Photos.get(image_id)
        if row is None:
            raise UserError("not_found")
        # a photo never changes, so whatever is cached is never stale and the cache's own lifetime is the only limit
        photos.set(image_id, row)
    return {"id": row["id"], "restaurant_id": row["restaurant_id"], "photo": row["photo"]}
`

// the uploading side: one name that has never been used, written once
const UPLOAD = `from katta import db, new_id


def upload_image(restaurant_id, photo):
    # a long name from the generator (48 bits), never the restaurant's id or a short random one: a restaurant uploads many photos, and a repeated name would
    # silently replace a photo (object storage only puts), which anyone may still hold the name of
    image_id = new_id()[3:]
    db("photo_store").Photos.put({"id": image_id, "restaurant_id": restaurant_id, "photo": photo})
    return {"id": image_id, "restaurant_id": restaurant_id}
`

const SCHEMA = `from katta import Table, key


class Photos(Table):
    # the name is the key: every view is one lookup by it
    id: str = key()
    restaurant_id: str
    photo: str
`

const SOURCES = {
  'view_service.py': VIEW,
  'upload_service.py': UPLOAD,
  'photo_store.py': SCHEMA,
  // 1,000,000 is the hot set (200 GB at 200 KB each) the problem names, so the full hit ratio is earned; 1 hour is the reference lifetime and a photo never changes, so it is never stale
  'photo_cache.py': 'from katta import Cache\n\n# 1,000,000 holds every hot photo at once; 1 hour is the lifetime the judge needs for the full hit ratio, and a photo never changes so it is never stale\ncache = Cache(ttl_seconds=3600, eviction="lru", max_items=1_000_000)\n',
}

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

// the cache-as-the-store mistake: a photo lives only in the cache, so it is gone when the cache is emptied
const CACHE_ONLY_VIEW = `from katta import cache, UserError


def get_image(image_id):
    row = cache("photo_cache").get(image_id)
    if row is None:
        raise UserError("not_found")
    return {"id": row["id"], "restaurant_id": row["restaurant_id"], "photo": row["photo"]}
`
const CACHE_ONLY_UPLOAD = `from katta import cache, new_id


def upload_image(restaurant_id, photo):
    image_id = new_id()[3:]
    cache("photo_cache").set(image_id, {"id": image_id, "restaurant_id": restaurant_id, "photo": photo}, ttl=100000)
    return {"id": image_id, "restaurant_id": restaurant_id}
`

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
    files: { 'view_service.py': swap(swap(swap(VIEW, '    photos = cache("photo_cache")\n    row = photos.get(image_id)\n    if row is None:\n', '    row = None\n    if row is None:\n'), '        photos.set(image_id, row)\n', ''), 'from katta import db, cache, UserError', 'from katta import db, UserError') },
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
    id: 'photos-only-in-the-cache',
    why: 'the cache is used as the store, so an uploaded photo is gone when the cache is emptied',
    files: { 'view_service.py': CACHE_ONLY_VIEW, 'upload_service.py': CACHE_ONLY_UPLOAD, 'photo_store.py': null },
    canvas: (c) => { c.nodes = c.nodes.filter((n) => n.id !== 'store'); c.edges = c.edges.filter((e) => e.from !== 'store' && e.to !== 'store'); c.edges.push({ from: 'u1', to: 'pc' }, { from: 'u2', to: 'pc' }) },
    expect: { verdict: 'Wrong Answer', test: 'a-photo-views-after-the-cache-is-emptied' },
  },
  {
    id: 'large-photo-cut-short',
    why: 'the photo is stored in a short field: only its first 1,000 characters are kept, so a large photo comes back cut',
    files: { 'upload_service.py': swap(UPLOAD, '"photo": photo}', '"photo": photo[:1000]}') },
    expect: { verdict: 'Wrong Answer', test: 'a-large-photo-comes-back-whole' },
  },
  {
    id: 'missing-view-wiring',
    why: 'the viewing service reads the cache but the canvas has no arrow to it',
    canvas: (c) => { dropEdge(c, 'v1', 'pc'); dropEdge(c, 'v2', 'pc') },
    expect: { verdict: 'Wiring Error' },
  },
]

// hidden tests no wrong design above is stopped by, each with the reason (the calibration test checks this list is exact)
const UNGUARDED = {}

// the kinds of generic test (JUDGE.md 8.9) no wrong design above is stopped by, each with the reason; same exactness check as UNGUARDED
const UNGUARDED_GENERIC = {
  restart: 'only a design whose state lives in the service itself loses a photo at a restart, and two copies already fail it on the first view (photos uploaded on one copy are viewed on the other)',
  cacheFlush: 'only a design that keeps photos in the cache loses them when it is emptied, and the problem\'s own hidden test a-photo-views-after-the-cache-is-emptied is written for exactly that and runs before the generic one',
}

module.exports = { UNGUARDED, UNGUARDED_GENERIC, slug: SLUG, lookup, canvas, files, SOURCES, WRONG, startingFiles: (judge) => templateFiles(judge, files(), (name) => KINDS[name]), swap, node: node1 }
