// Calibration designs for content/judges/news-feed.json (JUDGE.md 8.4): a reference design, the starting design and wrong designs
// Why this file exists: same as orderStatus.js; the judge file's tests and caps are measured against real designs, so a known-right design is Accepted and
// each known mistake gets exactly its verdict and test. It is test code: nothing here is served to readers.
const path = require('path')
const { loadComponents } = require('../../services/componentStore')
const { templateFiles } = require('./kit')

const lookup = loadComponents(path.join(__dirname, '..', '..', '..', 'content', 'components.json')).lookup
const SLUG = 'news-feed'

const node = (id, component, extra = {}) => ({ id, component, pos: [0, 0, 0], ...extra })

// The reference canvas: two zones, each with servers of the feed service (opens) and of the post service, one document store (two shards, one replica) and one
// three-node feed cache outside the zones, so every part on a request path survives losing one unit or one whole zone (JUDGE.md 5.5). Opens are 10 x the posts,
// so the two are separate services that grow separately. The cache is cleared by a post, which is what lets its lifetime be an hour (the page's whole lesson).
const canvas = () => ({
  v: 1,
  nodes: [
    node('reader', 'client', { app: 'reader_app' }),
    node('poster', 'client', { app: 'poster_app' }),
    node('lb', 'load-balancer'),
    node('f1', 'server', { file: 'feed_service.py', parent: 'za', props: { instances: 40 } }),
    node('f2', 'server', { file: 'feed_service.py', parent: 'zb', props: { instances: 40 } }),
    node('p1', 'server', { file: 'post_service.py', parent: 'za', props: { instances: 4 } }),
    node('p2', 'server', { file: 'post_service.py', parent: 'zb', props: { instances: 4 } }),
    node('db', 'document-database', { file: 'feeds_db.py', props: { shards: 2, replicas: 1 } }),
    node('fc', 'cache', { file: 'feed_cache.py', props: { nodes: 3 } }),
  ],
  groups: [
    { id: 'za', kind: 'zone', label: 'Zone A', pos: [0, 0, 0], size: [1, 1] },
    { id: 'zb', kind: 'zone', label: 'Zone B', pos: [0, 0, 0], size: [1, 1] },
  ],
  edges: [
    ['reader', 'lb'], ['poster', 'lb'], ['lb', 'f1'], ['lb', 'f2'], ['lb', 'p1'], ['lb', 'p2'],
    ['f1', 'fc'], ['f2', 'fc'], ['f1', 'db'], ['f2', 'db'], ['p1', 'db'], ['p2', 'db'], ['p1', 'fc'], ['p2', 'fc'],
  ].map(([from, to]) => ({ from, to })),
})

// the opening side: the hot path. One cache lookup, the store only on a miss (and the miss is cached, an empty feed too)
const FEED = `from katta import db, cache


def get_feed(user_id):
    feeds = cache("feed_cache")
    feed = feeds.get(user_id)
    if feed is None:
        # a miss: the one store read of an open; a user nobody has posted to gets an empty feed, which is cached like any other
        row = db("feeds_db").Feeds.get(user_id)
        feed = {"user_id": user_id, "posts": row["posts"] if row is not None else []}
        # no short ttl here: the post service clears a feed when it changes, so a cached feed is never stale and may live the cache's whole hour
        feeds.set(user_id, feed)
    return feed
`

// the posting side: one read and one write of the user's feed row, then the cached copy is cleared so the next open rebuilds it
const POST = `from katta import db, cache, new_id, now

KEEP = 20  # the page's feed: the newest 20 posts, about 4 KB


def publish_post(user_id, text):
    feeds = db("feeds_db").Feeds
    post = {"id": new_id(), "text": text}
    row = feeds.get(user_id)
    if row is None:
        feeds.insert({"user_id": user_id, "posts": [post], "updated_at": now()})
    else:
        # newest first, and the oldest fall off the end so a feed never outgrows its 4 KB
        feeds.update(user_id, posts=([post] + row["posts"])[:KEEP], updated_at=now())
    # cleared on both paths, the first post of a user too: an empty feed may be cached already, and it must not outlive the post by an hour
    cache("feed_cache").delete(user_id)
    return {"id": post["id"]}
`

const SCHEMA = `from katta import Table, key


class Feeds(Table):
    # the user is the key: every open and every post is one lookup by it, so the store can spread feeds over its shards
    user_id: str = key()
    posts: list
    updated_at: float
`

const SOURCES = {
  'feed_service.py': FEED,
  'post_service.py': POST,
  'feeds_db.py': SCHEMA,
  // 4,000,000 is 16 GB at 4 KB a feed, the owner's reference cache and four fifths of the 5,000,000 feeds, so the hit ratio is about 79 %; the hour is the lifetime the judge needs for the full ratio, and it is safe because a post clears its feed
  'feed_cache.py': 'from katta import Cache\n\n# 4,000,000 feeds is 16 GB at 4 KB; an hour is safe because a post clears the feed it changes, so a cached feed is never stale\ncache = Cache(ttl_seconds=3600, eviction="lru", max_items=4_000_000)\n',
}

// which template each file starts as (its part decides, JUDGE.md 3)
const KINDS = { 'feed_service.py': 'service', 'post_service.py': 'service', 'feeds_db.py': 'schema', 'feed_cache.py': 'cache' }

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
const cacheWith = (from, to) => swap(SOURCES['feed_cache.py'], from, to)

// the no-cache mistake: every open reads the store; the arrows to the cache go with it so the design has no dangling part
const noCache = (c) => { c.nodes = c.nodes.filter((n) => n.id !== 'fc'); c.edges = c.edges.filter((e) => e.to !== 'fc') }
const NO_CACHE_FEED = `from katta import db


def get_feed(user_id):
    row = db("feeds_db").Feeds.get(user_id)
    return {"user_id": user_id, "posts": row["posts"] if row is not None else []}
`
const NO_CACHE_POST = swap(swap(POST, 'from katta import db, cache, new_id, now', 'from katta import db, new_id, now'), '    cache("feed_cache").delete(user_id)\n', '')

// the cache-as-the-database mistake: the feeds live only in the cache, so an emptied cache forgets every post that was accepted
const CACHE_ONLY_FEED = `from katta import cache


def get_feed(user_id):
    feed = cache("feed_cache").get(user_id)
    return feed if feed is not None else {"user_id": user_id, "posts": []}
`
const CACHE_ONLY_POST = `from katta import cache, new_id

KEEP = 20


def publish_post(user_id, text):
    feeds = cache("feed_cache")
    post = {"id": new_id(), "text": text}
    feed = feeds.get(user_id)
    posts = [post] + (feed["posts"] if feed is not None else [])
    feeds.set(user_id, {"user_id": user_id, "posts": posts[:KEEP]}, ttl=100000)
    return {"id": post["id"]}
`

// the Python-variable mistake: the feeds are a dict in one service that serves both functions, but the service runs as two copies and each has its own
const MEMORY_SERVICE = `from katta import new_id

KEEP = 20
FEEDS = {}


def get_feed(user_id):
    return {"user_id": user_id, "posts": FEEDS.get(user_id, [])}


def publish_post(user_id, text):
    post = {"id": new_id(), "text": text}
    FEEDS[user_id] = ([post] + FEEDS.get(user_id, []))[:KEEP]
    return {"id": post["id"]}
`
// the canvas of that design: the post servers are gone (the feed servers take posts too) and so are the store and the cache nobody uses
const memoryCanvas = (c) => {
  const gone = new Set(['p1', 'p2', 'db', 'fc'])
  c.nodes = c.nodes.filter((n) => !gone.has(n.id))
  c.edges = c.edges.filter((e) => !gone.has(e.from) && !gone.has(e.to))
  c.edges.push({ from: 'lb', to: 'f1' }, { from: 'lb', to: 'f2' })
  c.edges = c.edges.filter((e, i) => c.edges.findIndex((x) => x.from === e.from && x.to === e.to) === i)
}

// the post service of the reference without its last step, the cached feed is never cleared (the long and the short lifetime mistakes both start from it)
const POST_NO_CLEAR = NO_CACHE_POST

// the first-post mistake: the cache is cleared on the update path only, so the empty feed a new user was shown stays cached after their first post
const POST_CLEAR_ON_UPDATE_ONLY = swap(swap(POST, '    cache("feed_cache").delete(user_id)\n', ''), '        feeds.update(user_id, posts=([post] + row["posts"])[:KEEP], updated_at=now())\n', '        feeds.update(user_id, posts=([post] + row["posts"])[:KEEP], updated_at=now())\n        cache("feed_cache").delete(user_id)\n')

// the write-through mistake: the new feed is built from the cached feed alone, so a post made after the cache expired starts again from an empty feed
const POST_FROM_THE_CACHE = `from katta import db, cache, new_id, now

KEEP = 20


def publish_post(user_id, text):
    feeds = db("feeds_db").Feeds
    post = {"id": new_id(), "text": text}
    cached = cache("feed_cache").get(user_id)
    posts = ([post] + (cached["posts"] if cached is not None else []))[:KEEP]
    if feeds.get(user_id) is None:
        feeds.insert({"user_id": user_id, "posts": posts, "updated_at": now()})
    else:
        feeds.update(user_id, posts=posts, updated_at=now())
    cache("feed_cache").set(user_id, {"user_id": user_id, "posts": posts})
    return {"id": post["id"]}
`

// the shared-key mistake: the feed is kept under a short code of the user (sixteen of them) to save rows, so users that share a code share a feed
const BUCKET = '    bucket = "b" + str(sum(ord(ch) for ch in user_id) % 16)\n'
const FEED_BUCKETS = swap(swap(swap(FEED, '    feeds = cache("feed_cache")\n', BUCKET + '    feeds = cache("feed_cache")\n'), 'feeds.get(user_id)', 'feeds.get(bucket)'), 'Feeds.get(user_id)', 'Feeds.get(bucket)').replace('feeds.set(user_id, feed)', 'feeds.set(bucket, feed)')
const POST_BUCKETS = swap(swap(swap(swap(swap(POST, '    post = {"id": new_id(), "text": text}\n', '    post = {"id": new_id(), "text": text}\n' + BUCKET), 'feeds.get(user_id)', 'feeds.get(bucket)'), 'feeds.update(user_id,', 'feeds.update(bucket,'), 'delete(user_id)', 'delete(bucket)'), '"user_id": user_id, "posts": [post]', '"user_id": bucket, "posts": [post]')

// Each wrong design is the reference with one mistake. expect is the verdict and, for a failed correctness test, the id of the test that must be named.
// atCaps: the design must still fail when every setting is raised to the judge file's caps (it is wrong by design, not by size)
const WRONG = [
  {
    id: 'no-cache',
    why: 'every open reads the store: at the rush (3 x the peak) that is 24,000 reads a second plus the posts\' own reads, more than the two shards the caps allow can answer',
    files: { 'feed_service.py': NO_CACHE_FEED, 'post_service.py': NO_CACHE_POST, 'feed_cache.py': null },
    canvas: noCache,
    expect: { verdict: "Doesn't Scale", test: 'rush-hour' },
    atCaps: true,
  },
  {
    id: 'small-cache',
    why: 'the cache holds 400,000 feeds, a tenth of the 50 lakh (1.6 GB of the 20 GB at 4 KB each): most opens miss, and at the rush the store is asked for more reads a second than its shards can answer',
    files: { 'feed_cache.py': cacheWith('max_items=4_000_000', 'max_items=400_000') },
    expect: { verdict: "Doesn't Scale", test: 'rush-hour' },
    atCaps: true,
  },
  {
    id: 'short-ttl-no-invalidate',
    why: 'the cache forgets a feed after 30 seconds, which keeps it fresh, but with 50 lakh feeds hardly any is opened twice in 30 seconds: almost every open misses and reaches the store',
    files: { 'feed_cache.py': cacheWith('ttl_seconds=3600', 'ttl_seconds=30'), 'post_service.py': POST_NO_CLEAR },
    expect: { verdict: "Doesn't Scale", test: 'rush-hour' },
    atCaps: true,
  },
  {
    id: 'long-ttl-no-invalidate',
    why: 'a post never clears its feed from the cache, so the cache keeps showing the feed as it was an hour ago, while the page allows 30 seconds',
    files: { 'post_service.py': POST_NO_CLEAR },
    expect: { verdict: 'Wrong Answer', test: 'a-feed-is-at-most-30-seconds-old' },
  },
  {
    id: 'clears-the-wrong-key',
    why: 'the post clears the cache under the id of the post, not under the user, so the user\'s cached feed is never cleared',
    files: { 'post_service.py': swap(POST, 'delete(user_id)', 'delete(post["id"])') },
    expect: { verdict: 'Wrong Answer', test: 'a-feed-is-at-most-30-seconds-old' },
  },
  {
    id: 'sql-feeds',
    why: 'the feeds are rows of a SQL database: a shard takes 1,000 writes a second, so the two shards the caps allow take 2,000, and the rush (3 x the peak) makes 2,400 posts a second',
    canvas: (c) => { node1(c, 'db').component = 'sql-database'; node1(c, 'db').props = { shards: 2, replicas: 1 } },
    expect: { verdict: "Doesn't Scale", test: 'rush-hour' },
    atCaps: true,
  },
  {
    id: 'feeds-only-in-the-cache',
    why: 'the cache is used as the database, so every accepted post is gone when the cache is emptied',
    files: { 'feed_service.py': CACHE_ONLY_FEED, 'post_service.py': CACHE_ONLY_POST, 'feeds_db.py': null },
    canvas: (c) => { c.nodes = c.nodes.filter((n) => n.id !== 'db'); c.edges = c.edges.filter((e) => e.from !== 'db' && e.to !== 'db') },
    expect: { verdict: 'Wrong Answer', test: 'a-post-survives-the-cache-being-emptied' },
  },
  {
    id: 'feeds-kept-in-a-python-variable',
    why: 'the feeds are a dict inside the services, which run as two copies (one in each zone): a post made on one copy is not seen by an open on the other',
    files: { 'feed_service.py': MEMORY_SERVICE, 'post_service.py': null, 'feeds_db.py': null, 'feed_cache.py': null },
    canvas: memoryCanvas,
    expect: { verdict: 'Wrong Answer', test: 'a-post-shows-in-the-feed' },
  },
  {
    id: 'oldest-post-first',
    why: 'a new post is added at the end of the feed, so the feed reads oldest first and, once full, drops the newest posts instead of the oldest',
    files: { 'post_service.py': swap(POST, '([post] + row["posts"])[:KEEP]', '(row["posts"] + [post])[-KEEP:]') },
    expect: { verdict: 'Wrong Answer', test: 'newest-post-comes-first' },
  },
  {
    id: 'feed-grows-forever',
    why: 'the feed is never cut to its newest 20, so it outgrows the 4 KB the page gives it and the cache is sized for feeds that no longer fit',
    files: { 'post_service.py': swap(POST, '([post] + row["posts"])[:KEEP]', '[post] + row["posts"]') },
    expect: { verdict: 'Wrong Answer', test: 'the-feed-keeps-the-newest-20' },
  },
  {
    id: 'users-share-sixteen-feeds',
    why: 'the feed is kept under a short code of the user (sixteen of them) to save rows, so users that share a code share a feed',
    files: { 'feed_service.py': FEED_BUCKETS, 'post_service.py': POST_BUCKETS },
    expect: { verdict: 'Wrong Answer', test: 'forty-feeds-stay-apart' },
  },
  {
    id: 'first-post-does-not-clear-the-cache',
    why: 'the cached feed is cleared on the update path only, so the empty feed a new user was shown stays cached for an hour after their first post',
    files: { 'post_service.py': POST_CLEAR_ON_UPDATE_ONLY },
    expect: { verdict: 'Wrong Answer', test: 'the-first-post-shows-after-an-empty-feed-was-read' },
  },
  {
    id: 'post-starts-from-the-cache',
    why: 'the new feed is built from the cached one, so a post made after the cache has forgotten the feed (two hours later) starts from an empty feed and the 19 older posts are lost',
    files: { 'post_service.py': POST_FROM_THE_CACHE },
    expect: { verdict: 'Wrong Answer', test: 'a-busy-feed-keeps-its-newest-20-over-hours' },
  },
  {
    id: 'too-few-servers',
    why: 'ten feed servers in each zone serve 10,000 opens a second between them, and the rush sends 24,000',
    canvas: (c) => { node1(c, 'f1').props = { instances: 10 }; node1(c, 'f2').props = { instances: 10 } },
    expect: { verdict: "Doesn't Scale", test: 'rush-hour' },
  },
  {
    id: 'tight-servers',
    why: 'twenty-seven feed servers in each zone run 89 % busy at the rush, so the slowest opens wait longer than the 120 ms the page allows',
    canvas: (c) => { node1(c, 'f1').props = { instances: 27 }; node1(c, 'f2').props = { instances: 27 } },
    expect: { verdict: "Doesn't Scale", test: 'rush-hour' },
  },
  {
    id: 'one-database-no-replica',
    why: 'a store with no replica is a single point of failure for every feed',
    canvas: (c) => { node1(c, 'db').props = { shards: 2, replicas: 0 } },
    expect: { verdict: 'Not Fault Tolerant', test: 'one-down' },
  },
  {
    id: 'all-servers-in-one-zone',
    why: 'every server sits in zone A, so when that zone is lost no open or post can be answered, though the store behind them is fine',
    canvas: (c) => { for (const id of ['f2', 'p2']) node1(c, id).parent = 'za' },
    expect: { verdict: 'Not Fault Tolerant', test: 'zone-down' },
  },
  {
    id: 'missing-cache-wiring',
    why: 'the feed service reads the cache but the canvas has no arrow to it',
    canvas: (c) => { dropEdge(c, 'f1', 'fc'); dropEdge(c, 'f2', 'fc') },
    expect: { verdict: 'Wiring Error' },
  },
]

// hidden tests no wrong design above is stopped by, each with the reason (the calibration test checks this list is exact)
const UNGUARDED = {}

// the kinds of generic test (JUDGE.md 8.9) no wrong design above is stopped by, each with the reason; same exactness check as UNGUARDED
const UNGUARDED_GENERIC = {
  restart: 'only a design whose state lives in the service itself loses a post at a restart, and two copies already fail it on the very first scenario (a post made on one copy is not seen by an open on the other)',
  cacheFlush: 'only a design that keeps feeds in the cache loses them when it is emptied, and the problem\'s own hidden test a-post-survives-the-cache-being-emptied is written for exactly that and runs before the generic one',
}

module.exports = { UNGUARDED, UNGUARDED_GENERIC, slug: SLUG, lookup, canvas, files, SOURCES, WRONG, startingFiles: (judge) => templateFiles(judge, files(), (name) => KINDS[name]), swap, node: node1 }
