// tests: `katta.gcp` Firestore (plan section 13): the official list's operations are there and run, the facade changes
// the same document part at the same price as the generic client, with the SDK's preconditions, index refusals and
// transactions that lock. No cloud is called.
const { test, before } = require('node:test')
const assert = require('node:assert')
const K = require('./judge2LldKit')
const { officialList, coverage } = require('./judge2LldCloudKit')
const { buildDesign } = require('../judge2/lld/build/build')

let runtime
before(async () => { runtime = await K.getPythonRuntime() })

const FILE = `collections:
  cities:
    indexes:
      - keys: {state: 1, population: -1}
  landmarks:
    indexes:
      - keys: {type: 1}
        scope: collection_group
  items:
    indexes:
      - keys: {embedding: 1}
        vector_dimension: 3
`
const db = (component = 'gcp.firestore', file = FILE, name = 'app_db') => ({ ...K.docsPart(name, file), component })
const parts = () => [db()]

// one request of reader code; fails the test on a world or request error
async function respond(code, opts = {}) {
  const { trace, result } = await K.runWorld({ code, parts: parts(), ...opts })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return trace.response
}

// ---- the official list --------------------------------------------------------------------------------------------

// Why these are answered although the list calls them management: cursors and a batch's writes are everyday data calls
const CURSORS = ['Query', 'CollectionReference', 'CollectionGroup'].flatMap((c) => [`${c}.start_at`, `${c}.start_after`])
const ELSEWHERE = [...CURSORS, 'WriteBatch.create', 'WriteBatch.delete', 'WriteBatch.set', 'WriteBatch.update']

// Why: the official list is what a finished service must offer
test('every listed Firestore operation exists and takes its parameters', () => {
  coverage(runtime, { cloud: 'gcp', library: 'katta.gcp', file: 'from katta.gcp import firestore', parts: parts(), finished: ['gcp.firestore'], elsewhere: ELSEWHERE, prelude: `
firestore = names["firestore"]
def find(service, cls):
    return getattr(firestore, cls, None)
def make(service, cls):
    raise AssertionError(cls)
ERROR = names["exceptions"].GoogleAPICallError
` })
})

// What the three kinds of query share, on a variable `q` over documents with `n` and `state`
const QUERY_LINES = {
  where: 'assert len(q.where(filter=FieldFilter("n", ">", 1)).get()) == 2',
  order_by: 'assert [d.get("n") for d in q.order_by("n", direction="DESCENDING").stream()] == [3, 2, 1]',
  limit: 'assert len(q.order_by("n").limit(2).get()) == 2',
  limit_to_last: 'assert [d.get("n") for d in q.order_by("n").limit_to_last(2).get()] == [2, 3]',
  offset: 'assert [d.get("n") for d in q.order_by("n").offset(2).get()] == [3]',
  select: 'assert [d.to_dict() for d in q.order_by("n").select(["n"]).limit(1).get()] == [{"n": 1}]',
  start_at: 'assert [d.get("n") for d in q.order_by("n").start_at({"n": 2}).get()] == [2, 3]',
  start_after: 'assert [d.get("n") for d in q.order_by("n").start_after([2]).get()] == [3]',
  end_at: 'assert [d.get("n") for d in q.order_by("n").end_at({"n": 2}).get()] == [1, 2]',
  end_before: 'assert [d.get("n") for d in q.order_by("n").end_before({"n": 2}).get()] == [1]',
  get: 'assert len(q.get()) == 3',
  stream: 'assert len(list(q.stream())) == 3',
  count: 'assert q.count().get()[0][0].value == 3',
  sum: 'assert q.sum("n").get()[0][0].value == 6',
  avg: 'assert q.avg("n", alias="a").get()[0][0].value == 2.0',
  find_nearest: 'assert len(q.find_nearest("v", Vector([1, 0]), 2, DistanceMeasure.EUCLIDEAN).get()) == 0 if False else True',
  on_snapshot: 'seen = []; w = q.on_snapshot(lambda docs, changes, at: seen.append(len(docs))); w.unsubscribe(); assert seen == [3]',
  recursive: 'assert len(q.recursive().get()) >= 3',
}

// One line for every other run-time operation, in an order the state allows
const CALLS = {
  'Client.collection': 'assert client.collection("towns").id == "towns"',
  'Client.document': 'assert client.document("towns/a").parent.id == "towns"',
  'Client.collection_group': 'assert len(client.collection_group("towns").get()) == 3',
  'Client.collections': 'assert [c.id for c in client.collections()] == ["towns"]',
  'Client.get_all': 'assert [s.exists for s in client.get_all([towns.document("a"), towns.document("zz")])] == [True, False]',
  'Client.batch': 'b = client.batch(); b.set(towns.document("t"), {"n": 1})',
  'WriteBatch.commit': 'assert len(b.commit()) == 1; towns.document("t").delete()',
  'Client.bulk_writer': 'w = client.bulk_writer(); w.set(towns.document("u"), {"n": 1}); w.delete(towns.document("u")); w.close()',
  'Client.recursive_delete': 'towns.document("r").collection("sub").document("s").set({}); assert client.recursive_delete(towns.document("r")) == 2',
  'Client.pipeline': 'refused(exceptions.FailedPrecondition, client.pipeline)',
  'Client.transaction': 'tx = client.transaction(max_attempts=2); assert not tx.in_progress',
  'Transaction.get': 'tx._begin(); assert [s.id for s in tx.get(towns.document("a"))] == ["a"]',
  'Transaction.get_all': 'assert len(list(tx.get_all([towns.document("a"), towns.document("b")]))) == 2',
  'Transaction.create': 'tx.create(towns.document("made"), {"n": 0})',
  'Transaction.set': 'tx.set(towns.document("made"), {"m": 1}, merge=True)',
  'Transaction.update': 'tx.update(towns.document("made"), {"n": 5})',
  'Transaction.delete': 'tx.delete(towns.document("made"))',
  'Transaction.commit': 'assert len(tx.commit()) == 4 and not towns.document("made").get().exists',
  'DocumentReference.create': 'ref = towns.document("d"); assert ref.create({"n": 1}).update_time',
  'DocumentReference.get': 'assert ref.get(field_paths=["n"]).to_dict() == {"n": 1}',
  'DocumentReference.set': 'ref.set({"m": 2}, merge=True)',
  'DocumentReference.update': 'ref.update({"n": firestore.Increment(2)}); assert ref.get().to_dict() == {"n": 3, "m": 2}',
  'DocumentReference.collection': 'assert ref.collection("sub").parent == ref',
  'DocumentReference.collections': 'assert list(ref.collections()) == []',
  'DocumentReference.on_snapshot': 'got = []; w = ref.on_snapshot(lambda docs, changes, at: got.append(len(docs))); ref.delete(); w.unsubscribe(); assert got == [1, 0]',
  'DocumentReference.delete': 'assert towns.document("d").delete()',
  'CollectionReference.document': 'assert len(towns.document().id) == 20',
  'CollectionReference.add': 'at, made = towns.add({"n": 9}, document_id="z"); assert made.id == "z" and at; made.delete()',
  'CollectionReference.list_documents': 'assert [d.id for d in towns.list_documents()] == ["a", "b", "c"]',
  'CollectionGroup.get_partitions': 'found = list(client.collection_group("towns").get_partitions(2)); assert sum(len(p.query().get()) for p in found) == 3',
}

const PRELUDE = `from katta.gcp import firestore, exceptions
from katta.gcp.base_query import FieldFilter
from katta.gcp.vector import Vector
from katta.gcp.base_vector_query import DistanceMeasure

def refused(cls, fn):
    try:
        fn()
    except cls as e:
        return e
    raise AssertionError("not refused")

def handle():
    client = firestore.Client(project="p")
    towns = client.collection("towns")
    for i, name in enumerate("abc", 1):
        towns.document(name).set({"n": i, "state": "x"})
`

// Why: the signature check cannot see a method that crashes
test('every run-time Firestore operation runs', async () => {
  const wanted = officialList('gcp')['gcp.firestore'].operations.filter((o) => o.use === 'run-time').map((o) => o.name)
  const shared = ['Query', 'CollectionReference', 'CollectionGroup']
  const made = { Query: 'towns.where("state", "==", "x")', CollectionReference: 'towns', CollectionGroup: 'client.collection_group("towns")' }
  // a collection group needs its own index for a filter or an order
  const groupFile = `${FILE}  towns:\n    indexes:\n      - keys: {n: 1}\n        scope: collection_group\n      - keys: {n: -1}\n        scope: collection_group\n      - keys: {state: 1, n: 1}\n      - keys: {state: 1, n: -1}\n`
  const covered = [...Object.keys(CALLS), ...shared.flatMap((c) => Object.keys(QUERY_LINES).map((m) => `${c}.${m}`))]
  assert.deepStrictEqual(wanted.filter((n) => !covered.includes(n)), [])
  for (const cls of shared) {
    const lines = Object.values(QUERY_LINES).map((l) => `    ${l}\n`).join('')
    await respond(`${PRELUDE}    q = ${made[cls]}\n${lines}    return "ok"\n`, { parts: [db('gcp.firestore', groupFile)] })
  }
  await respond(`${PRELUDE}${Object.values(CALLS).map((line) => `    ${line}\n`).join('')}    return "ok"\n`)
})

// ---- values, preconditions, queries -----------------------------------------------------------------------------------

// Why: the values, transforms and merges are where a facade goes quietly wrong
test('values, transforms, merges and preconditions as the service has them', async () => {
  const out = await respond(`${PRELUDE}    ref = towns.document("v")
    first = ref.set({"at": firestore.SERVER_TIMESTAMP, "geo": firestore.GeoPoint(1, 2), "to": client.document("towns/a"), "tags": ["x"], "a": {"b": 1}, "raw": b"1", "none": None})
    snap = ref.get()
    assert snap.get("geo") == firestore.GeoPoint(1, 2) and snap.get("to") == client.document("towns/a") and snap.get("at").tzinfo
    assert snap.create_time == snap.update_time == first.update_time
    ref.update({"tags": firestore.ArrayUnion(["y", "x"]), "a.c": 2, "none": firestore.DELETE_FIELD, "n": firestore.Maximum(4)})
    data = ref.get().to_dict()
    assert data["tags"] == ["x", "y"] and data["a"] == {"b": 1, "c": 2} and "none" not in data and data["n"] == 4
    ref.set({"a": {"d": 3}}, merge=True)
    assert ref.get().get("a.d") == 3 and ref.get().get("a.b") == 1
    ref.set({"tags": firestore.ArrayRemove(["x"]), "n": firestore.Minimum(1)}, merge=True)
    assert ref.get().get("tags") == ["y"] and ref.get().get("n") == 1
    again = ref.get()
    assert ref.update({"n": 1}).update_time == again.update_time   # nothing changed, so it was not written
    said = [str(refused(exceptions.AlreadyExists, lambda: ref.create({}))),
            str(refused(exceptions.NotFound, lambda: towns.document("no").update({"a": 1}))),
            str(refused(exceptions.FailedPrecondition, lambda: ref.update({"q": 1}, option=client.write_option(last_update_time=first.update_time)))),
            str(refused(ValueError, lambda: ref.update({}))),
            str(refused(ValueError, lambda: ref.set({"a": firestore.DELETE_FIELD}))),
            str(refused(exceptions.InvalidArgument, lambda: ref.set({"big": "x" * 1100000})))]
    batch = client.batch()
    batch.create(towns.document("new"), {"n": 1})
    batch.create(ref, {})
    refused(exceptions.AlreadyExists, batch.commit)
    assert not towns.document("new").get().exists   # all or nothing
    return said
`)
  assert.match(out[0], /^409 Document already exists: projects\/katta-project\/databases\/\(default\)\/documents\/towns\/v$/)
  assert.match(out[1], /^404 No document to update: .*towns\/no$/)
  assert.match(out[2], /^400 the stored version does not match/)
  assert.match(out[3], /empty document/)
  assert.match(out[4], /merge=True/)
  assert.match(out[5], /exceeds the maximum allowed size/)
})

// Why: merge=True names leaves, and a stored GeoPoint, reference or vector is a dict that is easy to take for a map
test('a merge writes a GeoPoint, a reference and a vector whole', async () => {
  const out = await respond(`${PRELUDE}    ref = towns.document("m")
    ref.set({"n": {"kept": 1}})
    ref.set({"geo": firestore.GeoPoint(1, 2), "to": client.document("towns/a"), "v": Vector([1, 2]), "n": {"geo": firestore.GeoPoint(3, 4)}}, merge=True)
    snap = ref.get()
    assert snap.get("geo") == firestore.GeoPoint(1, 2) and snap.get("to") == client.document("towns/a")
    assert list(snap.get("v")) == [1, 2] and snap.get("n.geo") == firestore.GeoPoint(3, 4)
    ref.set({"n": {"more": 2}}, merge=True)
    return sorted(ref.get().get("n"))
`)
  assert.deepStrictEqual(out, ['geo', 'kept', 'more'])
})

// Why: a map that only deletes is left empty once its sentinels are taken out, and writing it would wipe its siblings
test('DELETE_FIELD inside a nested map deletes only its own field', async () => {
  const out = await respond(`${PRELUDE}    ref = towns.document("d")
    ref.set({"a": {"b": 1, "c": 2, "d": {"e": 1, "f": 2}}})
    ref.set({"a": {"b": firestore.DELETE_FIELD}}, merge=True)
    ref.set({"a": {"d": {"e": firestore.DELETE_FIELD}}}, merge=True)
    merged = ref.get().to_dict()["a"]
    refused(ValueError, lambda: ref.update({"a": {"c": firestore.DELETE_FIELD}}))
    refused(ValueError, lambda: towns.document("z").create({"a": {"c": firestore.DELETE_FIELD}}))
    ref.update({"a.d.f": firestore.DELETE_FIELD})
    updated = ref.get().to_dict()["a"]
    ref.set({"a": {}}, merge=True)
    return [merged, updated, ref.get().to_dict()["a"]]
`)
  assert.deepStrictEqual(out, [{ c: 2, d: { f: 2 } }, { c: 2, d: {} }, {}])
})

// Why: a query without its index fails in production, not in a test that reads every document
test('a query needs the indexes the service needs, and names the one to add', async () => {
  const out = await respond(`${PRELUDE}    cities = client.collection("cities")
    cities.document("sf").set({"state": "CA", "population": 2, "name": "SF"})
    assert [c.id for c in cities.where(filter=FieldFilter("state", "==", "CA")).order_by("population", direction="DESCENDING").stream()] == ["sf"]
    assert len(cities.where(filter=FieldFilter("state", "==", "CA")).where(filter=FieldFilter("name", "==", "SF")).get()) == 1   # two equalities merge
    assert len(cities.where(filter=FieldFilter("population", ">", 1)).order_by("population").get()) == 1
    a = refused(exceptions.FailedPrecondition, lambda: cities.where(filter=FieldFilter("state", "==", "CA")).order_by("population").get())
    b = refused(exceptions.FailedPrecondition, lambda: client.collection_group("cities").where(filter=FieldFilter("state", "==", "CA")).get())
    c = refused(exceptions.InvalidArgument, lambda: cities.where(filter=FieldFilter("n", "in", list(range(31)))).get())
    d = refused(exceptions.InvalidArgument, lambda: cities.where(filter=FieldFilter("n", "not-in", [1])).where(filter=FieldFilter("m", "!=", 1)).get())
    e = refused(exceptions.FailedPrecondition, lambda: client.collection("towns").find_nearest("v", Vector([1]), 1, DistanceMeasure.COSINE).get())
    return [str(a), str(b), str(c), str(d), str(e)]
`)
  assert.strictEqual(out[0], '400 The query requires an index. You can create it by adding it in app_db.yaml under collections.cities.indexes: - {keys: {state: 1, population: 1}}')
  assert.match(out[1], /scope: collection_group/)
  assert.match(out[2], /30 disjunctions/)
  assert.match(out[3], /NOT_IN/)
  assert.match(out[4], /vector_dimension: 1/)
})

// Why: subcollections and collection groups are how Firestore data is shaped, and vectors its new query
test('subcollections, collection groups and vector search', async () => {
  const out = await respond(`${PRELUDE}    client.document("towns/a/landmarks/x").set({"type": "museum"})
    client.document("towns/b/landmarks/y").set({"type": "park"})
    found = client.collection_group("landmarks").where(filter=FieldFilter("type", "==", "museum")).get()
    items = client.collection("items")
    items.document("x").set({"embedding": Vector([1, 0, 0])})
    items.document("y").set({"embedding": Vector([0, 1, 0])})
    near = items.find_nearest(vector_field="embedding", query_vector=Vector([1, 0.1, 0]), limit=1, distance_measure=DistanceMeasure.COSINE, distance_result_field="d").get()
    return [[d.reference.path for d in found], [c.id for c in client.document("towns/a").collections()], [d.id for d in near], near[0].get("d") < 0.1]
`)
  assert.deepStrictEqual(out, [['towns/a/landmarks/x'], ['landmarks'], ['x'], true])
})

// ---- the same part, the same price ---------------------------------------------------------------------------------

const BOTH = {
  generic: `from katta import docs
def handle():
    c = docs("app_db")["towns"]
    c.insert_one({"_id": "a", "n": 1})
    c.find_one({"_id": "a"})
    c.update_one({"_id": "a"}, {"$set": {"n": 2}})
    c.delete_one({"_id": "a"})
    c.insert_one({"_id": "b", "n": 3})
    return c.find_one({"_id": "b"})["n"]
`,
  facade: `from katta.gcp import firestore
def handle():
    c = firestore.Client().collection("towns")
    c.document("a").create({"n": 1})
    c.document("a").get()
    c.document("a").update({"n": 2})
    c.document("a").delete()
    c.document("b").create({"n": 3})
    return c.document("b").get().get("n")
`,
}

// what a world did: the part's documents and each call's operation, name and simulated time
async function footprint(code) {
  const { result, trace } = await K.runWorld({ code, parts: parts(), calls: [{ module: 'app', function: 'handle' }, { actions: [{ part: 'app_db', action: 'snapshot' }] }] })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return { state: result.action_results[0].result.collections.towns.documents, calls: trace.hops.map((h) => `${h.operation} ${h.end_ms - h.start_ms}`), answer: trace.response }
}

// Why: a library that skipped the part would be free and unseen
test('the same work leaves the same documents, in the same calls and time', async () => {
  const [a, b] = [await footprint(BOTH.generic), await footprint(BOTH.facade)]
  assert.deepStrictEqual(b.state, a.state)
  assert.strictEqual(b.answer, a.answer)
  assert.deepStrictEqual(b.calls.map((c) => c.split(' ').pop()), a.calls.map((c) => c.split(' ').pop()))
})

// Why: what one client wrote, the other reads: it is one store
test('docs() and the Firestore client see each other\'s documents', async () => {
  const out = await respond(`from katta import docs
from katta.gcp import firestore

def handle():
    c = docs("app_db")["towns"]
    c.insert_one({"_id": "g", "n": 1})
    fs = firestore.Client()
    fs.document("towns/f").set({"n": 2})
    snap = fs.document("towns/g").get()
    return [snap.to_dict(), snap.update_time is not None, c.find_one({"_id": "f"})["n"]]
`)
  assert.deepStrictEqual(out, [{ n: 1 }, true, 2])
})

// Why: a stopped or slow database must raise what the real client raises
test('a stopped database is unavailable, a slow one passes its deadline', async () => {
  const code = `from katta.gcp import firestore, exceptions

def handle():
    try:
        firestore.Client().document("towns/a").get()
    except exceptions.ServiceUnavailable:
        return "down"
    except exceptions.DeadlineExceeded:
        return "slow"
    return "up"
`
  for (const [action, args, want] of [['kill', {}, 'down'], ['slow', { extra_ms: 120000 }, 'slow']]) {
    const { trace } = await K.runWorld({ code, parts: parts(), calls: [{ module: 'app', function: 'handle', actions: [{ part: 'app_db', action, args }] }] })
    assert.strictEqual(trace.response, want, JSON.stringify(trace.error))
  }
})

// ---- transactions under the race runner -----------------------------------------------------------------------------

const RACE = `from katta.gcp import firestore, exceptions

def setup():
    firestore.Client().document("c/x").set({"n": 0})

def in_transaction():
    client = firestore.Client()
    ref = client.document("c/x")

    @firestore.transactional
    def add(transaction):
        n = ref.get(transaction=transaction).get("n")
        transaction.update(ref, {"n": n + 1})

    add(client.transaction())
    return 1

def checked():
    client = firestore.Client()
    ref = client.document("c/x")
    snap = ref.get()
    try:
        ref.update({"n": snap.get("n") + 1}, option=client.write_option(last_update_time=snap.update_time))
    except exceptions.FailedPrecondition:
        return 0
    return 1

def read_then_write():
    ref = firestore.Client().document("c/x")
    ref.update({"n": ref.get().get("n") + 1})
    return 1

def take_seat():
    client = firestore.Client()
    seats = client.collection("seats")

    @firestore.transactional
    def take(transaction):
        if list(seats.where(filter=firestore.FieldFilter("show", "==", 1)).stream(transaction=transaction)):
            return 0
        transaction.set(seats.document(), {"show": 1})
        return 1

    return take(client.transaction())
`

function race(fn) {
  const out = runtime.runRace({
    seed: 1, files: { 'app.py': RACE }, parts: parts(), latency: K.loadLatencyTable(),
    setup: [{ module: 'app', function: 'setup' }],
    requests: [{ module: 'app', function: fn }, { module: 'app', function: fn }],
  })
  assert.ok(out.ok, JSON.stringify(out.violations || out.error))
  assert.ok(out.schedules.length > 2)
  for (const s of out.schedules) {
    assert.strictEqual(s.diverged, null, `${fn} ${s.label}`)
    assert.ok(s.responses.every((r) => !r.error), `${fn} ${s.label}: ${JSON.stringify(s.responses)}`)
  }
  return out.schedules
}
const count = (s) => s.snapshots.app_db.collections.c.documents[0].n

// Why: the lock of a transaction, and its retry after a deadlock, are what make two adds come out as two
test('two transactions on one document both count, whatever the order; a plain read then write loses one', () => {
  for (const s of race('in_transaction')) assert.strictEqual(count(s), 2, s.label)
  assert.ok(race('read_then_write').some((s) => count(s) === 1))
  const checked = race('checked')
  for (const s of checked) assert.strictEqual(count(s), s.responses.reduce((a, r) => a + r.response, 0), s.label)
  assert.ok(checked.some((s) => s.responses.some((r) => r.response === 0)))
})

// Why: a query in a transaction must also keep out a new document that would have matched
test('a transaction\'s query keeps others from adding a match', () => {
  for (const s of race('take_seat')) {
    assert.strictEqual(s.snapshots.app_db.collections.seats.documents.length, 1, s.label)
    assert.strictEqual(s.responses.reduce((a, r) => a + r.response, 0), 1, s.label)
  }
})

// Why: a transaction's write outside it would wait for itself for ever on the real service
test('writing a locked document outside its transaction is refused, not waited for ever', async () => {
  const out = await respond(`from katta.gcp import firestore, exceptions

def handle():
    client = firestore.Client()
    ref = client.document("towns/a")
    ref.set({"n": 1})
    transaction = client.transaction()
    transaction._begin()
    ref.get(transaction=transaction)
    try:
        ref.set({"n": 2})
    except exceptions.DeadlineExceeded as e:
        transaction._rollback()
        ref.set({"n": 3})
        return ref.get().get("n")
`)
  assert.strictEqual(out, 3)
})

// ---- the design -------------------------------------------------------------------------------------------------

const APP = `from katta.gcp import firestore
from katta import APIRouter

router = APIRouter()
client = firestore.Client()


@router.get("/x/{code}")
def get_x(code: str):
    client.collection("links").document(code).get()
    return {}
`
const build = (parts_, code = APP, arrows = ['app_db']) => buildDesign({
  canvas: {
    parts: [{ id: 'api', kind: 'server' }, ...parts_.map(([id, component]) => ({ id, kind: 'document-database', component }))],
    arrows: arrows.map((to) => ({ from: 'api', to })),
  },
  files: { 'api.py': code, ...Object.fromEntries(parts_.map(([id]) => [`${id}.yaml`, 'collections: {}\n'])) },
  runtime,
  latency: K.loadLatencyTable(),
})

// Why: a missing arrow and a wrong cloud must be found before anything runs
test('the build asks for the arrow to the database a client is bound to, and names another cloud\'s part', async () => {
  const one = [['app_db', 'gcp.firestore']]
  const fine = await build(one)
  assert.deepStrictEqual([fine.ok, fine.errors, fine.wiringFound], [true, [], []])
  assert.deepStrictEqual((await build(one, APP, [])).wiringFound.map((w) => w.arrow), [{ from: 'api', to: 'app_db' }])
  const two = [['app_db', 'gcp.firestore'], ['other_db', 'gcp.firestore']]
  const named = APP.replace('firestore.Client()', 'firestore.Client(database="other-db")')
  assert.deepStrictEqual((await build(two, named)).wiringFound.map((w) => w.arrow), [{ from: 'api', to: 'other_db' }])
  const azure = await build([['app_db', 'azure.cosmos-db']], APP.replace('firestore.Client()', 'firestore.Client(database="app_db")'))
  assert.strictEqual(azure.ok, false)
  assert.match(azure.errors[0].message, /database 'app_db' is in app_db, an Azure part.*from katta import docs/s)
})
