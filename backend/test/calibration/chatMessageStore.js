// Calibration designs for content/judges/chat-message-store.json (JUDGE.md 8.4): a reference design, the starting design and wrong designs
// Why this file exists: same as orderStatus.js; the judge file's tests and caps are measured against real designs, so a known-right design is Accepted and
// each known mistake gets exactly its verdict and test. It is test code: nothing here is served to readers.
const path = require('path')
const { loadComponents } = require('../../services/componentStore')
const { templateFiles } = require('./kit')

const lookup = loadComponents(path.join(__dirname, '..', '..', '..', 'content', 'components.json')).lookup
const SLUG = 'chat-message-store'

const node = (id, component, extra = {}) => ({ id, component, pos: [0, 0, 0], ...extra })

// The reference canvas: two zones of chat servers and one wide-column cluster outside the zones, so every part on a request path survives losing one unit or
// one whole zone (JUDGE.md 5.5). There is no cache on purpose: the page needs a message to show the moment it is sent, and a chat is opened far less often than
// the cluster could answer. One service holds the three functions because they share one client; the review has nothing to split.
const canvas = () => ({
  v: 1,
  nodes: [
    node('app', 'client', { app: 'chat_app' }),
    node('lb', 'load-balancer'),
    node('c1', 'server', { file: 'chat_service.py', parent: 'za', props: { instances: 32 } }),
    node('c2', 'server', { file: 'chat_service.py', parent: 'zb', props: { instances: 32 } }),
    node('kv', 'wide-column-database', { file: 'messages_db.py', props: { nodes: 4 } }),
  ],
  groups: [
    { id: 'za', kind: 'zone', label: 'Zone A', pos: [0, 0, 0], size: [1, 1] },
    { id: 'zb', kind: 'zone', label: 'Zone B', pos: [0, 0, 0], size: [1, 1] },
  ],
  edges: [['app', 'lb'], ['lb', 'c1'], ['lb', 'c2'], ['c1', 'kv'], ['c2', 'kv']].map(([from, to]) => ({ from, to })),
})

// the one service: a send is one insert (the store's unique send_key refuses a repeat, so the usual case costs one write and no read), a chat is opened with one
// lookup of its partition and the latest 20 are cut from it
const CHAT_SERVICE = `from katta import db, new_id, now, UserError, DuplicateKeyError

PAGE = 20  # the page's rule: opening a chat shows its latest 20 messages


def view(row):
    # the fields a caller sees; the send_key is the store's own business
    return {"message_id": row["message_id"], "chat_id": row["chat_id"], "sender_id": row["sender_id"], "body": row["body"], "sent_at": row["sent_at"]}


def get_messages(chat_id):
    # one read of one partition: the chat's index, so the cost does not grow with the number of chats
    rows = db("messages_db").Messages.find(chat_id=chat_id)
    # oldest first by the time sent; messages sent in one second keep the order they were written in (sorted is stable)
    rows = sorted(rows, key=lambda r: r["sent_at"])
    return {"chat_id": chat_id, "messages": [view(r) for r in rows[-PAGE:]]}


def send_message(chat_id, sender_id, body, client_msg_id):
    messages = db("messages_db").Messages
    row = {"message_id": new_id(), "chat_id": chat_id, "sender_id": sender_id, "body": body, "sent_at": now(),
           "send_key": sender_id + ":" + client_msg_id}
    try:
        # the send_key is unique, so a retry (the answer was lost) is refused by the store itself and the message is not saved twice
        messages.insert(row)
    except DuplicateKeyError:
        # the retry gets the message that was saved the first time, with its own id and time, so it keeps its place in the chat
        row = messages.find_one(send_key=row["send_key"])
    return view(row)


def get_message(message_id):
    row = db("messages_db").Messages.get(message_id)
    if row is None:
        raise UserError("not_found")
    return view(row)
`

const SCHEMA = `from katta import Table, key, index, unique


class Messages(Table):
    # the message id is the key: it never repeats, and a message is opened by it
    message_id: str = key()
    # a chat is read by its id, so it is indexed: this is the partition key, and without it every chat opened reads the whole table
    chat_id: str = index()
    # one sender's one send: a retry carries the same pair, and the store refuses to hold it twice
    send_key: str = unique()
    sender_id: str
    body: str
    sent_at: float
`

const SOURCES = {
  'chat_service.py': CHAT_SERVICE,
  'messages_db.py': SCHEMA,
}

// which template each file starts as (its part decides, JUDGE.md 3)
const KINDS = { 'chat_service.py': 'service', 'messages_db.py': 'schema', 'chat_cache.py': 'cache' }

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
// replaces the store with another component, keeping its file and arrows, so a wrong store differs from the reference in the store only
const storeAs = (c, component, props) => { const n = node1(c, 'kv'); n.component = component; n.props = props }

// the stale-read mistake: a chat is cached for 30 seconds and a send does not clear it, so the sender's own message is missing when the chat reloads
const STALE_CACHE_SERVICE = swap(swap(CHAT_SERVICE.replace('from katta import db,', 'from katta import db, cache,'), `    # one read of one partition: the chat's index, so the cost does not grow with the number of chats
    rows = db("messages_db").Messages.find(chat_id=chat_id)
`, `    chats = cache("chat_cache")
    cached = chats.get(chat_id)
    if cached is not None:
        return cached
    rows = db("messages_db").Messages.find(chat_id=chat_id)
`), `    return {"chat_id": chat_id, "messages": [view(r) for r in rows[-PAGE:]]}
`, `    page = {"chat_id": chat_id, "messages": [view(r) for r in rows[-PAGE:]]}
    chats.set(chat_id, page)
    return page
`)
const STALE_CACHE_FILE = 'from katta import Cache\n\n# 30 seconds is long enough to be useful at the rush, and it is never cleared by a send: the mistake\ncache = Cache(ttl_seconds=30, eviction="lru", max_items=100_000)\n'
const staleCacheCanvas = (c) => {
  c.nodes.push(node('cc', 'cache', { file: 'chat_cache.py', props: { nodes: 2 } }))
  c.edges.push({ from: 'c1', to: 'cc' }, { from: 'c2', to: 'cc' })
}

// the messages-and-nothing-else-in-the-cache mistake: the chats and the sent keys live only in the cache, so an emptied cache forgets every message and sends it again
const CACHE_ONLY_SERVICE = `from katta import cache, new_id, now, UserError

FOR_EVER = 10_000_000  # seconds: long enough that nothing expires inside a test


def get_messages(chat_id):
    return {"chat_id": chat_id, "messages": (cache("chat_cache").get("chat:" + chat_id) or [])[-20:]}


def send_message(chat_id, sender_id, body, client_msg_id):
    store = cache("chat_cache")
    seen = store.get("sent:" + sender_id + ":" + client_msg_id)
    if seen is not None:
        return seen
    message = {"message_id": new_id(), "chat_id": chat_id, "sender_id": sender_id, "body": body, "sent_at": now()}
    store.set("sent:" + sender_id + ":" + client_msg_id, message, ttl=FOR_EVER)
    store.set("message:" + message["message_id"], message, ttl=FOR_EVER)
    store.set("chat:" + chat_id, (store.get("chat:" + chat_id) or []) + [message], ttl=FOR_EVER)
    return message


def get_message(message_id):
    message = cache("chat_cache").get("message:" + message_id)
    if message is None:
        raise UserError("not_found")
    return message
`
const cacheOnlyCanvas = (c) => {
  c.nodes = c.nodes.filter((n) => n.id !== 'kv'); c.edges = c.edges.filter((e) => e.from !== 'kv' && e.to !== 'kv')
  c.nodes.push(node('cc', 'cache', { file: 'chat_cache.py', props: { nodes: 2 } }))
  c.edges.push({ from: 'c1', to: 'cc' }, { from: 'c2', to: 'cc' })
}

// the Python-variable mistake: the chats are a dict inside the service, which runs as two copies, and each copy has its own
const MEMORY_SERVICE = `from katta import new_id, now, UserError

CHATS = {}
SENT = {}


def get_messages(chat_id):
    return {"chat_id": chat_id, "messages": CHATS.get(chat_id, [])[-20:]}


def send_message(chat_id, sender_id, body, client_msg_id):
    key = sender_id + ":" + client_msg_id
    if key in SENT:
        return SENT[key]
    message = {"message_id": new_id(), "chat_id": chat_id, "sender_id": sender_id, "body": body, "sent_at": now()}
    SENT[key] = message
    CHATS.setdefault(chat_id, []).append(message)
    return message


def get_message(message_id):
    for chat in CHATS.values():
        for m in chat:
            if m["message_id"] == message_id:
                return m
    raise UserError("not_found")
`
const memoryCanvas = (c) => { c.nodes = c.nodes.filter((n) => n.id !== 'kv'); c.edges = c.edges.filter((e) => e.from !== 'kv' && e.to !== 'kv') }

// the ordering mistakes: the page is cut after sorting by something that is not the time sent, or the page is turned the wrong way up
const BY_ID_SERVICE = swap(CHAT_SERVICE, 'key=lambda r: r["sent_at"]', 'key=lambda r: r["message_id"]')
const NEWEST_FIRST_SERVICE = swap(CHAT_SERVICE, 'return {"chat_id": chat_id, "messages": [view(r) for r in rows[-PAGE:]]}', 'return {"chat_id": chat_id, "messages": [view(r) for r in rows[-PAGE:]][::-1]}')
// the whole-chat mistake: every message of the chat comes back, however long the chat is
const WHOLE_CHAT_SERVICE = swap(CHAT_SERVICE, 'for r in rows[-PAGE:]]', 'for r in rows]')

// the no-retry-check mistake: every send is a new message, so a retried send is saved twice
const NO_DEDUPE_SERVICE = swap(swap(CHAT_SERVICE, '"send_key": sender_id + ":" + client_msg_id', '"send_key": new_id()'), '        row = messages.find_one(send_key=row["send_key"])\n', '        raise\n')
// the client-ids-are-global mistake: the retry check ignores who sent, so a second sender who picks the same client id is told their message is the first sender's
const SHARED_CLIENT_ID_SERVICE = swap(CHAT_SERVICE, '"send_key": sender_id + ":" + client_msg_id', '"send_key": client_msg_id')
// the retry-moves-the-message mistake: the retry rewrites the saved message with the time of the retry, so it moves to the end of the chat
const RETRY_MOVES_SERVICE = swap(CHAT_SERVICE, '        row = messages.find_one(send_key=row["send_key"])\n', `        row = messages.find_one(send_key=row["send_key"])
        messages.update(row["message_id"], sent_at=now())
        row = messages.get(row["message_id"])
`)

// the message-id mistakes: the table is keyed by the send, and the message id is only an indexed field, so a repeated id is stored without a word
const SCHEMA_ID_NOT_KEY = swap(swap(SCHEMA, 'message_id: str = key()', 'message_id: str = index()'), 'send_key: str = unique()', 'send_key: str = key()')
const LOOKUP_BY_INDEX = (text) => swap(text, 'row = db("messages_db").Messages.get(message_id)', 'row = db("messages_db").Messages.find_one(message_id=message_id)')
const COUNTER_SERVICE = LOOKUP_BY_INDEX(swap(swap(CHAT_SERVICE, '"message_id": new_id()', '"message_id": next_id()'), 'def get_messages', `COUNTER = 0


def next_id():
    global COUNTER
    COUNTER += 1
    return "msg-" + str(COUNTER)


def get_messages`))
const TINY_SPACE_SERVICE = LOOKUP_BY_INDEX(swap(swap(CHAT_SERVICE.replace('from katta import', 'import random\nfrom katta import'), '"message_id": new_id()', '"message_id": "msg-" + str(random.randrange(4))'), 'new_id, ', ''))
// numbers its messages 1, 2, 3 in each chat, which is unique only inside a chat
const PER_CHAT_SERVICE = LOOKUP_BY_INDEX(swap(CHAT_SERVICE, '"message_id": new_id()', '"message_id": str(len(messages.find(chat_id=chat_id)) + 1)'))

// Each wrong design is the reference with one mistake. expect is the verdict and, for a failed correctness test, the id of the test that must be named.
// atCaps: the design must still fail when every setting is raised to the judge file's caps (it is wrong by design, not by size)
const WRONG = [
  {
    id: 'sql-messages',
    why: 'the messages are in a SQL database: 12,000 sends a second at the rush are far more than the 1,000 writes a shard takes, however many shards the caps allow',
    canvas: (c) => storeAs(c, 'sql-database', { shards: 4, replicas: 1 }),
    expect: { verdict: "Doesn't Scale", test: 'peak' },
    atCaps: true,
  },
  {
    id: 'no-index',
    why: 'a chat is looked up by chat_id and the table has no index on it: every chat opened reads every message ever sent, a hundred times the cost of an indexed read',
    files: { 'messages_db.py': swap(SCHEMA, 'chat_id: str = index()', 'chat_id: str') },
    expect: { verdict: "Doesn't Scale", test: 'peak' },
    atCaps: true,
  },
  {
    id: 'two-storage-nodes',
    why: 'two nodes hold the rush while both are up, but when one dies the other takes all 22,000 calls a second and is over its limit',
    canvas: (c) => { node1(c, 'kv').props = { nodes: 2 } },
    expect: { verdict: 'Not Fault Tolerant', test: 'a-node-dies-in-the-rush' },
  },
  {
    id: 'one-storage-node',
    why: 'one node holds the peak but not the rush (22,000 calls a second against its 10,000 reads and 20,000 writes), and when it dies nothing can be sent or read',
    canvas: (c) => { node1(c, 'kv').props = { nodes: 1 } },
    expect: { verdict: "Doesn't Scale", test: 'rush-hour' },
  },
  {
    id: 'all-servers-in-one-zone',
    why: 'every server sits in zone A, so when that zone is lost nothing can be sent or read, though the store behind them is fine',
    canvas: (c) => { node1(c, 'c2').parent = 'za' },
    expect: { verdict: 'Not Fault Tolerant', test: 'zone-down' },
  },
  {
    id: 'tight-servers',
    why: 'too few servers in each zone run so hot at the rush that the slowest requests wait longer than the 150 ms the page allows',
    canvas: (c) => { node1(c, 'c1').props = { instances: 24 }; node1(c, 'c2').props = { instances: 24 } },
    expect: { verdict: "Doesn't Scale", test: 'rush-hour' },
  },
  {
    id: 'reads-from-a-stale-cache',
    why: 'a chat is cached for 30 seconds and a send does not clear it, so a sender reloading the chat does not see the message they just sent',
    files: { 'chat_service.py': STALE_CACHE_SERVICE, 'chat_cache.py': STALE_CACHE_FILE },
    canvas: staleCacheCanvas,
    expect: { verdict: 'Wrong Answer', test: 'you-see-your-own-message-at-once' },
  },
  {
    id: 'messages-listed-by-id',
    why: 'the chat is sorted by message id instead of by the time sent, so the messages come back in an order that has nothing to do with the conversation',
    files: { 'chat_service.py': BY_ID_SERVICE },
    expect: { verdict: 'Wrong Answer', test: 'messages-come-in-the-order-they-were-sent' },
  },
  {
    id: 'newest-first',
    why: 'the latest 20 are listed newest first, so the chat reads backwards',
    files: { 'chat_service.py': NEWEST_FIRST_SERVICE },
    expect: { verdict: 'Wrong Answer', test: 'messages-come-in-the-order-they-were-sent' },
  },
  {
    id: 'a-retry-saves-the-message-twice',
    why: 'the send is not checked for a repeat, so a send whose answer was lost is saved twice and the chat shows it twice',
    files: { 'chat_service.py': NO_DEDUPE_SERVICE },
    expect: { verdict: 'Wrong Answer', test: 'a-retry-is-the-same-message' },
  },
  {
    id: 'client-ids-are-shared-by-senders',
    why: 'the retry check ignores who sent, so when two senders pick the same client id the second one\'s message is thrown away',
    files: { 'chat_service.py': SHARED_CLIENT_ID_SERVICE },
    expect: { verdict: 'Wrong Answer', test: 'senders-keep-their-own-client-ids' },
  },
  {
    id: 'a-retry-moves-the-message-to-the-end',
    why: 'a retried send is saved again with the time of the retry, so an old message jumps to the end of the chat',
    files: { 'chat_service.py': RETRY_MOVES_SERVICE },
    expect: { verdict: 'Wrong Answer', test: 'a-retry-keeps-the-message-where-it-was' },
  },
  {
    id: 'the-whole-chat-is-listed',
    why: 'every message of the chat comes back, not the latest 20, so a long chat gets slower to open every day',
    files: { 'chat_service.py': WHOLE_CHAT_SERVICE },
    expect: { verdict: 'Wrong Answer', test: 'only-the-latest-20-are-listed' },
  },
  {
    id: 'ids-from-a-counter-in-a-variable',
    why: 'the service runs as two copies and each counts alone, so two messages get the same id',
    files: { 'chat_service.py': COUNTER_SERVICE, 'messages_db.py': SCHEMA_ID_NOT_KEY },
    expect: { verdict: 'Wrong Answer', test: 'message-ids-never-repeat' },
  },
  {
    id: 'ids-from-a-tiny-space',
    why: 'message ids are drawn from a few values, so they repeat long before the 500 crore messages the page allows',
    files: { 'chat_service.py': TINY_SPACE_SERVICE, 'messages_db.py': SCHEMA_ID_NOT_KEY },
    expect: { verdict: 'Wrong Answer', test: 'message-ids-never-repeat' },
  },
  {
    id: 'ids-restart-in-every-chat',
    why: 'messages are numbered 1, 2, 3 inside each chat, which is not a message id: the same id opens a different message in every chat',
    files: { 'chat_service.py': PER_CHAT_SERVICE, 'messages_db.py': SCHEMA_ID_NOT_KEY },
    expect: { verdict: 'Wrong Answer', test: 'message-ids-never-repeat' },
  },
  {
    id: 'messages-only-in-the-cache',
    why: 'the cache is used as the database, so every message is gone when it is emptied',
    files: { 'chat_service.py': CACHE_ONLY_SERVICE, 'messages_db.py': null, 'chat_cache.py': 'from katta import Cache\n\ncache = Cache(ttl_seconds=3600, eviction="lru", max_items=1_000_000)\n' },
    canvas: cacheOnlyCanvas,
    expect: { verdict: 'Wrong Answer', test: 'a-message-survives-the-cache-being-emptied' },
  },
  {
    id: 'messages-kept-in-a-python-variable',
    why: 'the chats are a dict inside the service, which runs as two copies: a message sent to one copy is not in the other',
    files: { 'chat_service.py': MEMORY_SERVICE, 'messages_db.py': null },
    canvas: memoryCanvas,
    expect: { verdict: 'Wrong Answer', test: 'a-sent-message-is-in-the-chat' },
  },
  {
    id: 'missing-store-wiring',
    why: 'the service reads and writes the store but the canvas has no arrow from the servers to it',
    canvas: (c) => { dropEdge(c, 'c1', 'kv'); dropEdge(c, 'c2', 'kv') },
    expect: { verdict: 'Wiring Error' },
  },
]

// hidden tests no wrong design above is stopped by, each with the reason (the calibration test checks this list is exact)
const UNGUARDED = {}

// the kinds of generic test (JUDGE.md 8.9) no wrong design above is stopped by, each with the reason; same exactness check as UNGUARDED
const UNGUARDED_GENERIC = {
  restart: 'only a design whose state lives in the service itself loses a message at a restart, and two copies already fail it on the very first scenario (a message sent to one copy is not in the other)',
  cacheFlush: 'only a design that keeps the messages in the cache loses them when it is emptied, and the problem\'s own hidden test a-message-survives-the-cache-being-emptied is written for exactly that and runs before the generic one',
  retry: 'a message is saved once per send, so a repeat is the same message and the only way to break it is to save it twice or move it, which the visible test a-retry-is-the-same-message and the hidden a-retry-keeps-the-message-where-it-was already fail and run before the derived ones',
}

module.exports = { UNGUARDED, UNGUARDED_GENERIC, slug: SLUG, lookup, canvas, files, SOURCES, WRONG, startingFiles: (judge) => templateFiles(judge, files(), (name) => KINDS[name]), swap, node: node1 }
