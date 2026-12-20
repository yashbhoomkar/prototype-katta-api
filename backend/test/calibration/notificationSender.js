// Calibration designs for content/judges/notification-sender.json (JUDGE.md 8.4): a reference design, the starting design and wrong designs
// Why this file exists: the judge file's tests and caps are only trustworthy when a design known to be right is Accepted and each known mistake gets exactly its
// verdict and test (the owner's wrong designs: no queue, too few workers, no retry, a push sent twice). The wrong designs are test code, never served; the reference is the one design that is (content/solutions).
const path = require('path')
const { loadComponents } = require('../../services/componentStore')
const { templateFiles, loadSolution } = require('./kit')

// the catalogue the judge resolves component names with, loaded the way the server loads it
const lookup = loadComponents(path.join(__dirname, '..', '..', '..', 'content', 'components.json')).lookup
const SLUG = 'notification-sender'

// one node helper so a design reads as the picture it describes
const node = (id, component, extra = {}) => ({ id, component, pos: [0, 0, 0], ...extra })

// The reference design (canvas and files) is content, content/solutions/<slug>.json, because readers are shown it once they are signed in
// Why it is read from there and not written here: one source means CI keeps proving that the design readers are served is Accepted, and the wrong designs
// below are made from the very text readers see, so the two can never drift apart
const SOLUTION = loadSolution(SLUG)
const canvas = () => structuredClone(SOLUTION.canvas)
const SOURCES = SOLUTION.files.files

// the server's side: it only hands the send over, so the spike never reaches the store. It writes nothing, so the notification's id is made from the caller's key
const SEND = SOURCES['send_service.py']

// the worker's side: records a send once and tries a failed push again, which is what "delivered within 3 minutes, never lost, one push each" asks of it
const NOTIFIER = SOURCES['notifier.py']

// the table: the notification's id is the key, so a status check and the worker's duplicate check are each one lookup
const SCHEMA = SOURCES['notifications_db.py']

// the reference files; a wrong design replaces one or more of them
// which template each file starts as (its part decides, JUDGE.md 3)
const KINDS = { 'send_service.py': 'service', 'notifier.py': 'service', 'notifications_db.py': 'schema', 'notifications.py': 'topic' }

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

// the rule of the page's Endpoints section, as the hand-written designs below state it, so each of them differs from the reference by its one mistake and not by a missing refusal
const CHECK = '    if user_id == "" or body == "" or idempotency_key == "":\n        raise UserError("invalid_notification")\n'

// the no-queue mistake: the server pushes and records every send itself, so the store takes the whole spike
const INLINE_SEND = `from katta import db, external, UserError

def send_notification(user_id, body, idempotency_key):
${CHECK}    notification_id = "n-" + idempotency_key
    table = db("notifications_db").Notifications
    # the push and the write happen before the server answers, so every send of the spike is a store write and waits for the push service
    if table.get(notification_id) is None:
        status = "failed"
        for _ in range(5):
            try:
                if external("push").send(user_id)["ok"]:
                    status = "sent"
                    break
            except Exception:
                pass
        table.insert({"id": notification_id, "user_id": user_id, "body": body, "status": status})
    return {"id": notification_id, "status": "sent"}

def get_notification(notification_id):
    row = db("notifications_db").Notifications.get(notification_id)
    return {"id": notification_id, "status": row["status"] if row is not None else "queued"}
`

// the Python-variable mistake: the worker notes what it sent in its own memory, and a service runs as two copies that each have their own
const MEMORY_NOTIFIER = swap(swap(swap(NOTIFIER, '\n\n@on(', '\nSENT = set()  # per copy of the service: the other copy has its own\n\n\n@on('), '    if table.get(msg["id"]) is not None:\n        return\n', '    if msg["id"] in SENT:\n        return\n'), '    table.insert(', '    SENT.add(msg["id"])\n    if table.get(msg["id"]) is None:\n        table.insert(')

// the cache-as-the-database mistake: the record of what was sent lives in a cache, which is emptied without notice
const CACHE_SEND = `from katta import cache, publish, UserError

def send_notification(user_id, body, idempotency_key):
${CHECK}    notification_id = "n-" + idempotency_key
    publish("notifications", {"id": notification_id, "user_id": user_id, "body": body, "attempt": 1})
    return {"id": notification_id, "status": "queued"}

def get_notification(notification_id):
    row = cache("notifications_cache").get(notification_id)
    return {"id": notification_id, "status": row if row is not None else "queued"}
`
const CACHE_NOTIFIER = `from katta import cache, external, publish, on

MAX_ATTEMPTS = 5  # a push that never works must end as failed, or the queue never empties

@on("notifications")
def deliver(msg):
    sent = cache("notifications_cache")
    if sent.get(msg["id"]) is not None:
        return
    try:
        ok = external("push").send(msg["user_id"])["ok"]
    except Exception:
        ok = False
    if not ok and msg["attempt"] < MAX_ATTEMPTS:
        publish("notifications", {**msg, "attempt": msg["attempt"] + 1})
        return
    sent.set(msg["id"], "sent" if ok else "failed", ttl=100000)
`

// the front-door-only mistake: a cache of the keys the server has seen stops a retried send being published twice, but a queue that delivers a message twice is not a retry
const FRONT_DOOR_SEND = `from katta import cache, db, publish, UserError

def send_notification(user_id, body, idempotency_key):
${CHECK}    notification_id = "n-" + idempotency_key
    seen = cache("seen_keys")
    if seen.get(idempotency_key) is None:
        seen.set(idempotency_key, True, ttl=100000)
        publish("notifications", {"id": notification_id, "user_id": user_id, "body": body, "attempt": 1})
    return {"id": notification_id, "status": "queued"}

def get_notification(notification_id):
    row = db("notifications_db").Notifications.get(notification_id)
    return {"id": notification_id, "status": row["status"] if row is not None else "queued"}
`


// ---------- designs added with the endpoints (JUDGE.md 8.8.5)

// (b) the send looks the notification up first: a repeat of a recorded send is answered with what the worker recorded, and nothing is published for it
const CHECKING_SEND = `from katta import db, publish, UserError


def send_notification(user_id, body, idempotency_key):
${CHECK}    notification_id = "n-" + idempotency_key
    row = db("notifications_db").Notifications.get(notification_id)
    if row is not None:
        # a repeat of a send a worker has already recorded: the page lets the answer carry the recorded status, and nothing goes to the queue again
        return {"id": notification_id, "status": row["status"]}
    publish("notifications", {"id": notification_id, "user_id": user_id, "body": body, "attempt": 1})
    return {"id": notification_id, "status": "queued"}


def get_notification(notification_id):
    row = db("notifications_db").Notifications.get(notification_id)
    return {"id": notification_id, "status": row["status"] if row is not None else "queued"}
`

// (c) servers written as routes in a folder with a helper file, and workers that try the push again in their own loop (no message put back in the queue,
// so no arrow from the workers to it): two real differences from the reference, both allowed by the page
const SEND_RULES = `def check_send(user_id, body, idempotency_key):
    # one place for the page's refusal rule, so no route can forget it (an empty key would make every send the same notification)
    return user_id != "" and body != "" and idempotency_key != ""


def notification_id_of(idempotency_key):
    # the id comes from the caller's key, so a retried send is the same notification and the worker can tell it has seen it
    return "n-" + idempotency_key
`
const SEND_ROUTES = `from katta import db, publish, app, HTTPException
from .rules import check_send, notification_id_of


@app.post("/notifications")
def send(user_id, body, idempotency_key):
    if not check_send(user_id, body, idempotency_key):
        # 400 as the contract lists, before anything is published
        raise HTTPException(400, "invalid_notification")
    notification_id = notification_id_of(idempotency_key)
    publish("notifications", {"id": notification_id, "user_id": user_id, "body": body})
    return {"id": notification_id, "status": "queued"}


@app.get("/notifications/{notification_id}")
def check(notification_id):
    row = db("notifications_db").Notifications.get(notification_id)
    # an id nobody sent reads queued, as the page says: the server cannot tell it from one still waiting
    return {"id": notification_id, "status": row["status"] if row is not None else "queued"}
`
const WORKER_POLICY = `MAX_TRIES = 5  # a push that never works must end as failed, or the worker never finishes with the message


def record_for(msg, sent):
    # the row a worker records: sent when a push got through, failed when every try was used
    return {"id": msg["id"], "user_id": msg["user_id"], "body": msg["body"], "status": "sent" if sent else "failed"}
`
const WORKER_HANDLER = `from katta import db, external, on
from .policy import MAX_TRIES, record_for


@on("notifications")
def deliver(msg):
    table = db("notifications_db").Notifications
    # the queue can hand the same message over twice: a notification already recorded is done
    if table.get(msg["id"]) is not None:
        return
    sent = False
    for _ in range(MAX_TRIES):
        # the tries are made here, in one go, so the message never goes back to the queue
        try:
            sent = external("push").send(msg["user_id"])["ok"]
        except Exception:
            sent = False
        if sent:
            break
    table.insert(record_for(msg, sent))
`
// the reference canvas with each server pointed at its folder's entry file, so the folder design runs on the same drawing
const foldersCanvas = (c) => {
  node1(c, 'a1').file = 'send_server/routes.py'
  node1(c, 'a2').file = 'send_server/routes.py'
  node1(c, 'w1').file = 'notify_worker/handler.py'
  node1(c, 'w2').file = 'notify_worker/handler.py'
  dropEdge(c, 'w1', 'q')
  dropEdge(c, 'w2', 'q')
}

// Designs that must be Accepted with every test passed, and with no hint but the ones an entry names (the judge never forces one answer).
// Each file list is the change from the reference: files given are replaced or added, null removes one. The correct-designs test runs each one the way it runs the reference.
const CORRECT = [
  {
    id: 'reference',
    why: 'the reference: the send hands the message to the queue and writes nothing, the worker records the outcome and puts a failed push back in the queue, two zones of servers and workers',
    files: {},
  },
  {
    id: 'send-reads-the-store-first',
    why: 'the send looks the notification up before it publishes, and answers a repeat of a recorded send with its status (the page allows it); the store takes the reads too',
    files: { 'send_service.py': CHECKING_SEND },
  },
  {
    id: 'routes-in-folders-retry-in-the-worker',
    why: 'the servers are routes in a folder with a helper file, and the worker tries the push again in its own loop instead of putting the message back in the queue (so the canvas has no arrow from the workers to the queue); the rules are the reference\'s',
    files: { 'send_service.py': null, 'notifier.py': null, 'send_server/routes.py': SEND_ROUTES, 'send_server/rules.py': SEND_RULES, 'notify_worker/handler.py': WORKER_HANDLER, 'notify_worker/policy.py': WORKER_POLICY },
    canvas: foldersCanvas,
  },
]

// ---------- wrong designs added with the endpoints

// a send that answers the refusal with the wrong status (422, not the 400 the contract lists), written as a route so its status is its own to choose
const WRONG_STATUS_SEND = `from katta import db, publish, app, HTTPException


@app.post("/notifications")
def send(user_id, body, idempotency_key):
    if user_id == "" or body == "" or idempotency_key == "":
        # 422 is "I understood but cannot process it"; the contract says 400, "a bad request", and a client may treat the two differently
        raise HTTPException(422, "invalid_notification")
    notification_id = "n-" + idempotency_key
    publish("notifications", {"id": notification_id, "user_id": user_id, "body": body, "attempt": 1})
    return {"id": notification_id, "status": "queued"}


@app.get("/notifications/{notification_id}")
def check(notification_id):
    row = db("notifications_db").Notifications.get(notification_id)
    return {"id": notification_id, "status": row["status"] if row is not None else "queued"}
`
// a send that publishes first and checks afterwards: the message is already in the queue when the error is raised
const CHECK_AFTER_PUBLISH_SEND = `from katta import publish, db, UserError


def send_notification(user_id, body, idempotency_key):
    notification_id = "n-" + idempotency_key
    publish("notifications", {"id": notification_id, "user_id": user_id, "body": body, "attempt": 1})
    # too late: a worker will still push this, though the caller was told the send was refused
    if user_id == "" or body == "" or idempotency_key == "":
        raise UserError("invalid_notification")
    return {"id": notification_id, "status": "queued"}


def get_notification(notification_id):
    row = db("notifications_db").Notifications.get(notification_id)
    return {"id": notification_id, "status": row["status"] if row is not None else "queued"}
`

// Each wrong design is the reference with one mistake. expect is the verdict and, for a failed test, the id of the test that must be named.
// atCaps: the design must still fail when every setting is raised to the judge file's caps (it is wrong by design, not by size)
const WRONG = [
  {
    id: 'no-queue',
    why: 'the servers push and record every send themselves: the store takes the whole spike of about 12,000 writes a second (two document shards take 6,000) and a send waits for the push service',
    files: { 'send_service.py': INLINE_SEND, 'notifier.py': null, 'notifications.py': null },
    canvas: (c) => {
      c.nodes = c.nodes.filter((n) => !['q', 'w1', 'w2'].includes(n.id))
      c.edges = c.edges.filter((e) => !['q', 'w1', 'w2'].includes(e.from) && !['q', 'w1', 'w2'].includes(e.to))
      c.edges.push({ from: 'a1', to: 'push' }, { from: 'a2', to: 'push' })
    },
    expect: { verdict: "Doesn't Scale", test: 'the-spike' },
    atCaps: true,
  },
  {
    id: 'too-few-servers',
    why: 'ten servers in each zone take 10,000 sends a second between them, and the spike sends about 12,000',
    canvas: (c) => { node1(c, 'a1').props = { instances: 10 }; node1(c, 'a2').props = { instances: 10 } },
    expect: { verdict: "Doesn't Scale", test: 'the-spike' },
  },
  {
    id: 'tight-servers',
    why: 'thirteen servers in each zone are 92 % busy in the spike, so a send waits longer than the promise allows',
    canvas: (c) => { node1(c, 'a1').props = { instances: 13 }; node1(c, 'a2').props = { instances: 13 } },
    expect: { verdict: "Doesn't Scale", test: 'the-spike' },
  },
  {
    id: 'workers-for-the-average',
    why: 'twelve workers in each zone are sized for the normal 1,000 a second with room to spare, but after the spike they clear the backlog far too slowly',
    canvas: (c) => { node1(c, 'w1').props = { instances: 12 }; node1(c, 'w2').props = { instances: 12 } },
    expect: { verdict: 'Not Fault Tolerant', test: 'match-starts' },
  },
  {
    id: 'one-database-no-replica',
    why: 'a store with no replica is a single point of failure for every worker that records a send',
    canvas: (c) => { node1(c, 'db').props = { shards: 2, replicas: 0 } },
    expect: { verdict: 'Not Fault Tolerant', test: 'one-down' },
  },
  {
    id: 'sql-store',
    why: 'a SQL database takes 1,000 writes a second a shard, so the two shards the caps allow record 1,500 notifications a second at most (each also costs a read): that is under the 2 x headroom, and far under what clearing the backlog after the spike takes',
    canvas: (c) => { const n = node1(c, 'db'); n.component = 'sql-database'; n.props = { shards: 2, replicas: 1 } },
    expect: { verdict: "Doesn't Scale", test: 'headroom' },
    atCaps: true,
  },
  {
    id: 'one-shard-store',
    why: 'one document shard takes 3,000 writes a second, less than the workers need to clear the backlog after the spike',
    canvas: (c) => { node1(c, 'db').props = { shards: 1, replicas: 1 } },
    expect: { verdict: 'Not Fault Tolerant', test: 'match-starts' },
  },
  {
    id: 'all-servers-in-one-zone',
    why: 'every server and worker sits in zone A, so when that zone is lost nothing can be sent or delivered',
    canvas: (c) => { for (const id of ['a2', 'w2']) node1(c, id).parent = 'za' },
    expect: { verdict: 'Not Fault Tolerant', test: 'zone-down' },
  },
  {
    id: 'no-dedupe-at-the-worker',
    why: 'the worker does not look for a notification it has already recorded, so a send the client retried (two messages for one key) is pushed twice',
    files: { 'notifier.py': swap(NOTIFIER, '    if table.get(msg["id"]) is not None:\n        return\n', '') },
    expect: { verdict: 'Wrong Answer', test: 'send-retry-after-a-database-error' },
  },
  {
    id: 'dedupe-only-at-the-front-door',
    why: 'a cache of seen keys at the server stops a retry being published twice, but the queue delivers at least once: the same message arrives twice and the worker pushes twice',
    files: { 'send_service.py': FRONT_DOOR_SEND, 'notifier.py': swap(NOTIFIER, '    if table.get(msg["id"]) is not None:\n        return\n', ''), 'seen_keys.py': 'from katta import Cache\n\ncache = Cache(ttl_seconds=3600, eviction="lru", max_items=1_000_000)\n' },
    canvas: (c) => { c.nodes.push(node('seen', 'cache', { file: 'seen_keys.py' })); c.edges.push({ from: 'a1', to: 'seen' }, { from: 'a2', to: 'seen' }) },
    expect: { verdict: 'Wrong Answer', test: 'generic-duplicate-a-send-is-delivered-and-recorded' },
  },
  {
    id: 'a-timeout-loses-the-notification',
    why: 'the worker catches the push service timing out and records the notification as failed at once, so a notification a second try would have delivered is lost',
    files: { 'notifier.py': swap(NOTIFIER, '        if msg["attempt"] < MAX_ATTEMPTS:', '        if False:') },
    expect: { verdict: 'Wrong Answer', test: 'a-push-that-times-out-is-tried-again' },
  },
  {
    id: 'retries-for-ever',
    why: 'the worker puts a failed push back in the queue with no limit, so a push that never works keeps the queue from ever emptying and the notification is never recorded as failed',
    files: { 'notifier.py': swap(NOTIFIER, '        if msg["attempt"] < MAX_ATTEMPTS:', '        if True:') },
    expect: { verdict: 'Wrong Answer', test: 'a-push-that-never-works-ends-as-failed' },
  },
  {
    id: 'a-timeout-crashes-the-worker',
    why: 'the worker does not expect the push service to time out, so the error escapes and nothing is recorded',
    // the try/except around the push, cut out whole (its comment lines included), so the call is bare
    files: { 'notifier.py': swap(NOTIFIER, NOTIFIER.slice(NOTIFIER.indexOf('    try:'), NOTIFIER.indexOf('    if not sent:')), '    sent = external("push").send(msg["user_id"])["ok"]\n') },
    expect: { verdict: 'Runtime Error', test: 'a-push-that-times-out-is-tried-again' },
  },
  {
    id: 'a-refusal-counts-as-sent',
    why: 'the worker only watches for errors, but the push service can also answer {ok: false}: the notification is recorded as sent although no phone got it',
    files: { 'notifier.py': swap(NOTIFIER, '        sent = external("push").send(msg["user_id"])["ok"]\n', '        external("push").send(msg["user_id"])\n        sent = True\n') },
    expect: { verdict: 'Wrong Answer', test: 'a-refused-push-is-tried-again' },
  },
  {
    id: 'one-notification-per-offer-text',
    why: 'the id is made from the text, so forty users sent the same offer share one notification and the worker pushes to the first only',
    files: { 'send_service.py': swap(SEND, 'notification_id = "n-" + idempotency_key', 'notification_id = "n-" + body') },
    expect: { verdict: 'Wrong Answer', test: 'the-same-offer-goes-to-every-user' },
  },
  {
    id: 'sent-only-in-a-python-variable',
    why: 'the worker remembers what it sent in a set inside the service, which runs as two copies: a retried message that reaches the other copy is pushed again',
    files: { 'notifier.py': MEMORY_NOTIFIER },
    expect: { verdict: 'Wrong Answer', test: 'send-retry-after-a-database-error' },
  },
  {
    id: 'status-only-in-a-cache',
    why: 'what was sent is kept in a cache, so when the cache is emptied the notification is queued again as far as anyone can tell',
    files: { 'send_service.py': CACHE_SEND, 'notifier.py': CACHE_NOTIFIER, 'notifications_db.py': null, 'notifications_cache.py': 'from katta import Cache\n\ncache = Cache(ttl_seconds=100000, eviction="lru", max_items=1_000_000)\n' },
    canvas: (c) => { node1(c, 'db').component = 'cache'; node1(c, 'db').file = 'notifications_cache.py'; node1(c, 'db').props = { nodes: 1 } },
    expect: { verdict: 'Wrong Answer', test: 'generic-flush-a-send-is-delivered-and-recorded' },
  },
  {
    id: 'empty-key-accepted',
    why: 'a send with an empty idempotency key is taken: every empty key makes the id "n-", so the notifications of different users are taken for repeats of one another',
    files: { 'send_service.py': swap(SEND, ' or idempotency_key == ""', '') },
    expect: { verdict: 'Wrong Answer', test: 'a-send-with-no-idempotency-key-is-refused' },
  },
  {
    id: 'empty-text-accepted',
    why: 'a send with no text is taken, and a user is pushed an empty notification',
    files: { 'send_service.py': swap(SEND, ' or body == ""', '') },
    expect: { verdict: 'Wrong Answer', test: 'a-send-with-no-text-is-refused' },
  },
  {
    id: 'empty-user-accepted',
    why: 'a send with no user is taken, and the push service is asked to push to nobody',
    files: { 'send_service.py': swap(SEND, 'user_id == "" or ', '') },
    expect: { verdict: 'Wrong Answer', test: 'a-send-with-no-user-is-refused' },
  },
  {
    id: 'invalid-notification-answered-with-422',
    why: 'the send is refused, but the answer carries the status 422 and not the 400 the contract lists, so a client cannot tell it from any other bad request',
    files: { 'send_service.py': WRONG_STATUS_SEND },
    expect: { verdict: 'Wrong Answer', test: 'a-send-with-no-idempotency-key-is-refused' },
  },
  {
    id: 'refused-send-is-published-anyway',
    why: 'the send publishes first and checks afterwards, so a worker still pushes a send the caller was told was refused',
    files: { 'send_service.py': CHECK_AFTER_PUBLISH_SEND },
    expect: { verdict: 'Wrong Answer', test: 'a-refused-send-changes-nothing' },
  },
  {
    id: 'unknown-id-is-not-found',
    why: 'the status check answers not_found for an id the store has no row for, but that is also a notification still waiting in the queue, and the page says it reads queued',
    files: { 'send_service.py': swap(SEND, '    row = db("notifications_db").Notifications.get(notification_id)\n', '    row = db("notifications_db").Notifications.get(notification_id)\n    if row is None:\n        raise UserError("not_found")\n') },
    expect: { verdict: 'Wrong Answer', test: 'an-unknown-notification-reads-queued' },
  },
  {
    id: 'missing-queue-wiring',
    why: 'the servers publish to the queue but the canvas has no arrow from them to it',
    canvas: (c) => { dropEdge(c, 'a1', 'q'); dropEdge(c, 'a2', 'q') },
    expect: { verdict: 'Wiring Error' },
  },
  {
    id: 'missing-retry-wiring',
    why: 'the worker puts a failed push back in the queue, but the canvas has no arrow from the workers to it',
    canvas: (c) => { dropEdge(c, 'w1', 'q'); dropEdge(c, 'w2', 'q') },
    expect: { verdict: 'Wiring Error' },
  },
]

// hidden tests no wrong design above is stopped by, each with the reason (the calibration test checks this list is exact)
const UNGUARDED = {}

// the kinds of generic test (JUDGE.md 8.9) no wrong design above is stopped by, each with the reason; same exactness check as UNGUARDED
const UNGUARDED_GENERIC = {
  retry: 'the two designs the derived retry test was written for (no dedupe at the worker, a set in a Python variable) fail the hidden send-retry-after-a-database-error first, which repeats the send and counts the pushes, so the derived test is never the one that stops a design',
  restart: 'a message waits in the queue, which a restart of the services does not empty, and the record is in the store: only a design that keeps state in the service itself loses a send at a restart, and two copies already fail it on the first scenario (see sent-only-in-a-python-variable)',
}

module.exports = { CORRECT, UNGUARDED, UNGUARDED_GENERIC, slug: SLUG, lookup, canvas, files, SOURCES, WRONG, startingFiles: (judge) => templateFiles(judge, files(), (name) => KINDS[name]), swap, node: node1 }
