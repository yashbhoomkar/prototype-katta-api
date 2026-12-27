// tests: the document part simulator and the reader's `docs` client (plan phase L4b, 24-FORMATS.md section 4):
// pymongo's Collection and Cursor with their exact results, the filter and update subset, indexes (lookups without a
// scan, unique indexes, plans in the hop detail), conditional writes and races, TTL on the simulated clock, pymongo's
// and bson's errors, faults, the `<name>.yaml` checks and determinism.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { runWorld, docsPart, getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')

before(async () => { await getPythonRuntime() })

// Why zero latency for timing tests: TTL boundaries are checked to the millisecond.
const table = loadLatencyTable()
const NO_LATENCY = { ...table, 'document-database': { ...table['document-database'], read_ms: 0, write_ms: 0 } }

// Why these indexes: user (compound, for IXSCAN) on orders, a unique code on aliases (claims and races; in its own
// collection because a unique index treats a missing field as null, so documents without a code would collide), and
// a TTL on sessions.
const FILE = `# orders_db.yaml
collections:
  orders:
    indexes:
      - keys: {user: 1, created: -1}
  aliases:
    indexes:
      - keys: {code: 1}
        unique: true
  sessions:
    ttl: {field: seen, expire_after_seconds: 10}
`
const db = (text = FILE) => docsPart('orders_db', text)
const prelude = `from katta import docs, ObjectId, ReturnDocument, ASCENDING, DESCENDING, DuplicateKeyError, WriteError, OperationFailure, BulkWriteError, InvalidDocument, DocumentTooLarge, InvalidId, InvalidOperation, ServerSelectionTimeoutError, NetworkTimeout, ExecutionTimeout, ConfigurationError, PyMongoError, ConnectionFailure, AutoReconnect
import datetime
orders = docs("orders")
aliases = docs("aliases")
def err(fn):
    try:
        fn()
        return "ok"
    except (PyMongoError, InvalidDocument, InvalidId, TypeError, ValueError, OverflowError) as e:
        code = getattr(e, "code", None)
        return type(e).__name__ + ("(%s)" % code if code is not None else "") + ": " + str(e)
def seed():
    orders.insert_many([
        {"_id": 1, "user": "u1", "status": "paid", "total": 30, "tags": ["a", "b"], "ship": {"city": "Pune"}},
        {"_id": 2, "user": "u1", "status": "new", "total": 10, "tags": ["b"]},
        {"_id": 3, "user": "u2", "status": "paid", "total": 20.5, "note": None},
        {"_id": 4, "user": "u3", "status": "shipped", "total": 5, "ship": {"city": "Mumbai"}},
    ])
`

// Runs `body` (reader code after the prelude) as one request and returns its response, failing on a trace error.
async function respond(body, opts = {}) {
  const { trace, result } = await runWorld({ code: prelude + body, parts: [db()], ...opts })
  assert.ok(result.ok, `world refused: ${JSON.stringify(result.violations)}`)
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return trace.response
}

// Builds the database from `text`, expects the world to refuse it, and returns the first violation.
async function fileRefusal(text) {
  const { result } = await runWorld({ code: 'def handle():\n    return 1\n', parts: [db(text)] })
  assert.strictEqual(result.ok, false, `expected a refusal for:\n${text}`)
  return result.violations[0]
}

// ---- inserts and _id --------------------------------------------------------------------------------------------

// Why: pymongo adds `_id` to the reader's own dict, inserted_id is an ObjectId, find_one takes an id as its filter, and
// ObjectId behaves like bson's (24 hex characters, parse, compare, generation time from the simulated clock).
test('insert_one: _id added to the reader dict, ObjectId from the simulated clock, find_one by id or by plain id', async () => {
  const r = await respond(`
def handle():
    doc = {"user": "u", "status": "paid"}
    res = orders.insert_one(doc)
    oid = res.inserted_id
    return [type(oid).__name__, doc["_id"] == oid, len(str(oid)), ObjectId(str(oid)) == oid, repr(oid)[:10],
            orders.find_one({"_id": oid})["status"], orders.find_one(oid)["user"], orders.find_one({"_id": ObjectId()}),
            list(orders.find_one(oid).keys()), res.acknowledged, oid.generation_time.isoformat(), ObjectId.is_valid("zz"),
            err(lambda: ObjectId("nothex")), ObjectId() > oid, isinstance(oid, ObjectId)]
`)
  assert.deepStrictEqual(r.slice(0, 9), ['ObjectId', true, 24, true, "ObjectId('", 'paid', 'u', null, ['_id', 'user', 'status']])
  assert.deepStrictEqual(r.slice(9), [true, '2026-01-01T00:00:00+00:00', false,
    "InvalidId: 'nothex' is not a valid ObjectId, it must be a 12-byte input or a 24-character hex string", true, true])
})

// Why: insert_many returns ids in order; a duplicate stops an ordered insert and is skipped by an unordered one, both
// reporting BulkWriteError with nInserted and the failing index, as pymongo does.
test('insert_many: ordered stops at the first duplicate, unordered goes on; BulkWriteError details', async () => {
  const r = await respond(`
def bulk(ordered):
    try:
        orders.insert_many([{"_id": 10}, {"_id": 10}, {"_id": 11}], ordered=ordered)
    except BulkWriteError as e:
        return [e.code, e.details["nInserted"], [w["index"] for w in e.details["writeErrors"]], e.details["writeErrors"][0]["code"]]
def handle():
    out = [orders.insert_many([{"a": 1}, {"_id": "x"}]).inserted_ids[1]]
    out.append(bulk(True))
    orders.delete_many({})
    out.append(bulk(False))
    out.append(orders.count_documents({}))
    out.append(err(lambda: orders.insert_many([])))
    return out
`)
  assert.deepStrictEqual(r, ['x', [65, 1, [1], 11000], [65, 2, [1], 11000], 2, 'TypeError: documents must be a non-empty list'])
})

// ---- finds ------------------------------------------------------------------------------------------------------

// Why: the filter subset of 24 section 4.2 with Mongo's own semantics: arrays match by element, dotted paths reach
// into objects, null matches a missing field, and comparisons never cross types.
test('filters: every operator of the subset, array elements, dotted paths, null and missing, no cross-type compare', async () => {
  const r = await respond(`
def ids(f):
    return sorted(d["_id"] for d in orders.find(f))
def handle():
    seed()
    return [
        ids({"status": "paid"}), ids({"total": {"$gt": 10}}), ids({"total": {"$gte": 10, "$lt": 30}}), ids({"total": {"$lte": 5}}),
        ids({"status": {"$ne": "paid"}}), ids({"status": {"$in": ["new", "shipped"]}}), ids({"status": {"$nin": ["new", "shipped"]}}),
        ids({"tags": "b"}), ids({"tags": ["b"]}), ids({"ship.city": "Pune"}), ids({"note": None}), ids({"note": {"$exists": True}}),
        ids({"ship": {"$exists": False}}), ids({"$or": [{"user": "u3"}, {"total": 10}]}), ids({"$and": [{"user": "u1"}, {"status": "paid"}]}),
        ids({"total": {"$not": {"$gt": 10}}}), ids({"status": {"$gt": 5}}), ids({"total": 20.5}), ids({"total": {"$eq": 30.0}}),
        err(lambda: list(orders.find({"total": {"$near": 1}}))), err(lambda: orders.find("nope")),
    ]
`)
  assert.deepStrictEqual(r, [
    [1, 3], [1, 3], [2, 3], [4], [2, 4], [2, 4], [1, 3], [1, 2], [2], [1], [1, 2, 3, 4], [3], [2, 3], [2, 4], [1], [2, 4], [], [3], [1],
    'OperationFailure(2): unknown operator: $near',
    'TypeError: filter must be an instance of dict, bson.son.SON, or any other type that inherits from collections.Mapping',
  ])
})

// Why: the cursor is how a page of results is read: sort on one or several fields, skip, limit, projections in both
// modes, the lazy run, and pymongo's refusal to change a cursor once it has returned documents.
test('cursor: sort by one and two fields, skip, limit, projections, to_list, count_documents, no options after reading', async () => {
  const r = await respond(`
def handle():
    seed()
    out = []
    out.append([d["_id"] for d in orders.find().sort("total", DESCENDING)])
    out.append([d["_id"] for d in orders.find().sort([("user", ASCENDING), ("total", DESCENDING)]).skip(1).limit(2)])
    out.append([d["_id"] for d in orders.find({}, sort=[("total", 1)], limit=2)])
    out.append(orders.find_one({"_id": 1}, {"user": 1, "ship.city": 1}))
    out.append(orders.find_one({"_id": 1}, {"_id": 0, "tags": 0, "ship": 0, "status": 0}))
    out.append(orders.find_one({"_id": 2}, ["status"]))
    out.append(err(lambda: orders.find_one({"_id": 1}, {"user": 1, "tags": 0})))
    cur = orders.find({"user": "u1"})
    out.append(next(cur)["_id"])
    out.append(err(lambda: cur.sort("total")))
    out.append([d["_id"] for d in cur])
    out.append(len(orders.find().to_list()))
    out.append([orders.count_documents({}), orders.count_documents({"status": "paid"}), orders.count_documents({}, skip=1, limit=2)])
    out.append([d["_id"] for d in orders.find().sort("note", 1)][:2])
    return out
`)
  assert.deepStrictEqual(r, [
    [1, 3, 2, 4], [2, 3], [4, 2],
    { _id: 1, user: 'u1', ship: { city: 'Pune' } }, { user: 'u1', total: 30 }, { _id: 2, status: 'new' },
    'OperationFailure(31254): Cannot do exclusion on field tags in inclusion projection',
    1, 'InvalidOperation: cannot set options after executing query', [2], 4, [4, 2, 2], [1, 2],
  ])
})

// ---- updates ----------------------------------------------------------------------------------------------------

// Why: UpdateResult's counts are what reader code branches on (matched vs modified, upserted_id), and each operator of
// the subset must change the document exactly as MongoDB does.
test('updates: $set (dotted), $unset, $inc, $push with $each, $setOnInsert on upsert, matched and modified counts', async () => {
  const r = await respond(`
def res(x):
    return [x.matched_count, x.modified_count, x.upserted_id]
def handle():
    seed()
    out = []
    out.append(res(orders.update_one({"_id": 1}, {"$set": {"status": "shipped", "ship.zip": "411001"}, "$inc": {"total": 5}})))
    out.append(res(orders.update_one({"_id": 1}, {"$set": {"status": "shipped"}})))
    out.append(res(orders.update_many({"user": "u1"}, {"$push": {"tags": {"$each": ["z", "y"]}}, "$unset": {"ship": ""}})))
    out.append(res(orders.update_one({"_id": 99}, {"$set": {"a": 1}})))
    out.append(res(orders.update_one({"_id": 99, "user": "u9"}, {"$set": {"a": 1}, "$setOnInsert": {"created": "now"}}, upsert=True)))
    out.append(res(orders.update_one({"_id": 99}, {"$set": {"a": 2}, "$setOnInsert": {"created": "later"}}, upsert=True)))
    out.append(orders.find_one({"_id": 99}))
    out.append(orders.find_one({"_id": 1}))
    up = aliases.update_one({"code": "fresh"}, {"$inc": {"n": 1}}, upsert=True)
    out.append([type(up.upserted_id).__name__, aliases.find_one({"code": "fresh"})["n"], up.raw_result["updatedExisting"]])
    out.append(res(orders.update_many({"total": {"$lt": 0}}, {"$set": {"x": 1}})))
    return out
`)
  assert.deepStrictEqual(r, [
    [1, 1, null], [1, 0, null], [2, 2, null], [0, 0, null], [0, 0, 99], [1, 1, null],
    { _id: 99, user: 'u9', a: 2, created: 'now' },
    { _id: 1, user: 'u1', status: 'shipped', total: 35, tags: ['a', 'b', 'z', 'y'] },
    ['ObjectId', 1, false], [0, 0, null],
  ])
})

// Why: the server's and the driver's refusals of a bad update, each with its class and code, and nothing changed.
test('update errors: non-numeric $inc, _id change, unknown modifier, conflicting paths, no $ operators, $push on a string', async () => {
  const r = await respond(`
def handle():
    seed()
    return [
        err(lambda: orders.update_one({"_id": 1}, {"$inc": {"status": 1}})),
        err(lambda: orders.update_one({"_id": 1}, {"$inc": {"total": "x"}})),
        err(lambda: orders.update_one({"_id": 1}, {"$set": {"_id": 5}})),
        err(lambda: orders.update_one({"_id": 1}, {"$bit": {"total": {"and": 1}}})),
        err(lambda: orders.update_one({"_id": 1}, {"$set": {"ship": 1}, "$unset": {"ship.city": ""}})),
        err(lambda: orders.update_one({"_id": 1}, {"status": "x"})),
        err(lambda: orders.update_one({"_id": 1}, {})),
        err(lambda: orders.update_one({"_id": 1}, {"$push": {"status": "x"}})),
        isinstance(WriteError("x"), OperationFailure),
        orders.find_one({"_id": 1})["status"],
    ]
`)
  assert.match(r[0], /^WriteError\(14\): Cannot apply \$inc to a value of non-numeric type\. \{_id: 1\} has the field 'status' of non-numeric type string$/)
  assert.match(r[1], /^WriteError\(14\): Cannot increment with non-numeric argument/)
  assert.strictEqual(r[2], "WriteError(66): Performing an update on the path '_id' would modify the immutable field '_id'")
  assert.match(r[3], /^WriteError\(9\): Unknown modifier: \$bit/)
  assert.match(r[4], /^WriteError\(40\): Updating the path 'ship.city' would create a conflict at 'ship'$/)
  assert.strictEqual(r[5], 'ValueError: update only works with $ operators')
  assert.strictEqual(r[6], 'ValueError: update cannot be empty')
  assert.match(r[7], /^WriteError\(2\): The field 'status' must be an array but is of type string/)
  assert.deepStrictEqual(r.slice(8), [true, 'paid'])
})

// ---- conditional writes and races -------------------------------------------------------------------------------

// Why: find_one_and_update is the atomic claim of 24 section 4.2: two workers claiming "the next pending job" get two
// different jobs, the third gets None, and BEFORE/AFTER return the right version.
test('race: find_one_and_update claims one job per worker; BEFORE and AFTER versions; nothing left gives None', async () => {
  const code = prelude + `
def setup():
    orders.insert_many([{"_id": "j1", "state": "pending", "pri": 2}, {"_id": "j2", "state": "pending", "pri": 1}])
def claim(worker):
    job = orders.find_one_and_update({"state": "pending"}, {"$set": {"state": "taken", "by": worker}},
                                     sort=[("pri", 1)], return_document=ReturnDocument.AFTER)
    return None if job is None else [job["_id"], job["state"], job["by"]]
def before():
    return orders.find_one_and_update({"_id": "j1"}, {"$set": {"state": "done"}})["state"]
`
  const { traces } = await runWorld({
    code, parts: [db()],
    calls: [{ module: 'app', function: 'setup' }, { module: 'app', function: 'claim', args: ['w1'] },
      { module: 'app', function: 'claim', args: ['w2'] }, { module: 'app', function: 'claim', args: ['w3'] },
      { module: 'app', function: 'before' }],
  })
  assert.deepStrictEqual(traces.slice(1).map((t) => t.response), [['j2', 'taken', 'w1'], ['j1', 'taken', 'w2'], null, 'taken'])
})

// Why: a unique index is the document store's create-if-absent: of two writers taking one code exactly one wins, the
// other gets DuplicateKeyError 11000 with MongoDB's E11000 message; a missing field counts as null for uniqueness.
test('race: two inserts of one unique code, exactly one wins with DuplicateKeyError 11000; missing fields collide as null', async () => {
  const code = prelude + `
def take(who):
    try:
        aliases.insert_one({"code": "abc", "owner": who})
        return [who, "won"]
    except DuplicateKeyError as e:
        return [who, "lost", e.code, str(e), e.details["keyValue"], isinstance(e, WriteError)]
def missing():
    aliases.insert_one({"x": 1})
    return err(lambda: aliases.insert_one({"x": 2}))
`
  const { traces } = await runWorld({
    code, parts: [db()],
    calls: [{ module: 'app', function: 'take', args: ['w1'] }, { module: 'app', function: 'take', args: ['w2'] }, { module: 'app', function: 'missing' }],
  })
  assert.deepStrictEqual(traces[0].response, ['w1', 'won'])
  assert.deepStrictEqual(traces[1].response, ['w2', 'lost', 11000,
    'E11000 duplicate key error collection: orders_db.aliases index: code_1 dup key: { code: \'abc\' }', { code: 'abc' }, true])
  assert.strictEqual(traces[1].hops[1].outcome, 'DuplicateKeyError')
  assert.match(traces[2].response, /^DuplicateKeyError\(11000\): E11000 .* index: code_1 dup key: \{ code: None \}$/)
})

// ---- indexes and plans ------------------------------------------------------------------------------------------

// Why: a range on an index's first field walks one stretch of the index; counted as a full scan it failed L-G14 for a
// correct design
test('plans: a range on the first field of an index is an index scan of the documents inside it', async () => {
  const { trace } = await runWorld({
    code: prelude + `
def handle():
    orders.create_index("total")
    for i in range(10):
        orders.insert_one({"_id": i, "user": "u%d" % i, "total": i, "note": i})
    a = [d["_id"] for d in orders.find({"total": {"$gte": 3, "$lt": 5}})]
    b = [d["_id"] for d in orders.find({"$and": [{"total": {"$gt": 7}}, {"note": {"$lt": 9}}]})]
    c = [d["_id"] for d in orders.find({"_id": {"$lte": 1}})]
    d = [d["_id"] for d in orders.find({"user": {"$gt": "u8"}})]
    list(orders.find({"note": {"$gt": 5}}))
    list(orders.find({"total": {"$ne": 5}}))
    return [a, b, c, d]
`, parts: [db()],
  })
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  assert.deepStrictEqual(trace.response, [[3, 4], [8], [0, 1], [9]])
  const finds = trace.hops.filter((h) => h.operation === 'find').map((h) => [h.detail.plan, h.detail.examined])
  assert.deepStrictEqual(finds, [['IXSCAN total_1', 2], ['IXSCAN total_1', 2], ['IXSCAN _id_', 2], ['IXSCAN user_1_created_-1', 1], ['COLLSCAN', 10], ['COLLSCAN', 10]])
})

// Why: the later meter prices a find by how it ran: by _id (IDHACK) and by an indexed field (IXSCAN) never examine
// other documents; any other filter scans (COLLSCAN) and says how many it examined.
test('plans: _id and indexed equality look up without a scan; other filters scan and report what they examined', async () => {
  const { trace } = await runWorld({
    code: prelude + `
def handle():
    seed()
    for i in range(20):
        orders.insert_one({"user": "bulk", "total": i})
    orders.find_one({"_id": 3})
    list(orders.find({"_id": {"$in": [1, 2]}}))
    list(orders.find({"user": "u1", "status": "paid"}))
    list(orders.find({"$and": [{"user": {"$in": ["u2", "u3"]}}]}))
    list(orders.find({"status": "paid"}))
    orders.create_index([("status", 1)])
    list(orders.find({"status": "paid"}))
    return orders.create_index("total", name="by_total")
`, parts: [db()],
  })
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  const finds = trace.hops.filter((h) => h.operation === 'find').map((h) => [h.detail.plan, h.detail.examined, h.detail.returned])
  assert.deepStrictEqual(finds, [['IDHACK', 1, 1], ['IDHACK', 2, 2], ['IXSCAN user_1_created_-1', 2, 1],
    ['IXSCAN user_1_created_-1', 2, 2], ['COLLSCAN', 24, 2], ['IXSCAN status_1', 2, 2]])
  assert.strictEqual(trace.response, 'by_total')
})

// Why: a unique index created over existing duplicates must fail (the data breaks it), and creating an existing index
// again is a no-op returning its name.
test('create_index: a unique index over duplicates fails 11000, the same index twice is a no-op, a name clash fails 86', async () => {
  const r = await respond(`
def handle():
    seed()
    return [err(lambda: orders.create_index("user", unique=True)), orders.create_index([("status", 1)]),
            orders.create_index([("status", 1)]), err(lambda: orders.create_index([("total", 1)], name="status_1")),
            err(lambda: orders.create_index([("total", 2)]))]
`)
  assert.match(r[0], /^DuplicateKeyError\(11000\): E11000 duplicate key error collection: orders_db.orders index: user_1/)
  assert.deepStrictEqual(r.slice(1, 3), ['status_1', 'status_1'])
  assert.match(r[3], /^OperationFailure\(86\)/)
  assert.strictEqual(r[4], 'ValueError: bad sort specification')
})

// Why: review finding: an index on a path through an array of sub-documents (items.sku) filed every document under
// null, so an IXSCAN found nothing and a unique index refused every second insert. Each element is its own key
// (multikey), the index and a scan return the same documents, and uniqueness collides only on a shared element.
test('multikey: an index on items.sku answers like a scan; unique collides only on a shared element value', async () => {
  const { trace } = await runWorld({
    code: prelude + `
def handle():
    orders.create_index("items.sku")
    orders.insert_many([{"_id": 1, "items": [{"sku": "a"}, {"sku": "b"}]}, {"_id": 2, "items": [{"sku": "c"}]},
                        {"_id": 3, "items": {"sku": "b"}}, {"_id": 4}])
    found = [sorted(d["_id"] for d in orders.find({"items.sku": v})) for v in ("b", "c", None)]
    scanned = [sorted(d["_id"] for d in orders.find({"$or": [{"items.sku": v}]})) for v in ("b", "c", None)]
    aliases.create_index("lines.sku", unique=True)
    aliases.insert_one({"_id": "x", "code": "x", "lines": [{"sku": "a"}, {"sku": "b"}]})
    other = aliases.insert_one({"_id": "y", "code": "y", "lines": [{"sku": "c"}]}).inserted_id
    clash = err(lambda: aliases.insert_one({"_id": "z", "code": "z", "lines": [{"sku": "d"}, {"sku": "b"}]}))
    return [found, scanned, other, clash, aliases.count_documents({})]
`, parts: [db()],
  })
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  const [found, scanned, other, clash, count] = trace.response
  assert.deepStrictEqual(found, [[1, 3], [2], [4]])
  assert.deepStrictEqual(scanned, found)
  assert.strictEqual(other, 'y')
  assert.match(clash, /^DuplicateKeyError\(11000\): .*index: lines\.sku_1 dup key: \{ lines\.sku: 'b' \}/)
  assert.strictEqual(count, 2)
  const plans = trace.hops.filter((h) => h.operation === 'find').map((h) => h.detail.plan)
  assert.deepStrictEqual(plans.slice(0, 3), ['IXSCAN items.sku_1', 'IXSCAN items.sku_1', 'IXSCAN items.sku_1'])
})

// Why: review finding: MongoDB keeps one index per key pattern, so the same keys under another name is
// IndexOptionsConflict (85); the same keys and name again stays a no-op.
test('create_index: the same keys under another name fail 85; the same keys and name are a no-op', async () => {
  const r = await respond(`
def handle():
    first = orders.create_index([("status", 1)])
    return [first, orders.create_index([("status", 1)], name="status_1"),
            err(lambda: orders.create_index([("status", 1)], name="by_status"))]
`)
  assert.deepStrictEqual(r.slice(0, 2), ['status_1', 'status_1'])
  assert.strictEqual(r[2], 'OperationFailure(85): Index already exists with a different name: status_1')
})

// Why: review finding: create_index with the same name and keys but other options (unique, TTL) is
// IndexOptionsConflict 85 in MongoDB; 86 stays for the same name over different keys.
test('create_index: same name and keys with other options fail 86, as MongoDB 8 answers; same name over other keys fails 86', async () => {
  const r = await respond(`
def handle():
    orders.create_index([("status", 1)])
    return [err(lambda: orders.create_index([("status", 1)], unique=True)),
            err(lambda: orders.create_index([("total", 1)], name="status_1"))]
`)
  // Why both specs in MongoDB's shell spelling: the server prints the requested and existing index (review round 3).
  assert.strictEqual(r[0], 'OperationFailure(86): An equivalent index already exists with the same name but different options. ' +
    'Requested index: { v: 2, key: { status: 1 }, name: "status_1", unique: true }, ' +
    'existing index: { v: 2, key: { status: 1 }, name: "status_1" }')
  assert.match(r[1], /^OperationFailure\(86\): An existing index has the same name/)
})

// Why: review finding: index keys held the whole array as well as its elements, so a unique index on tags collided on
// equal whole arrays only by accident and an equality with an array relied on that extra key. Keys are the elements
// (an empty array is the key []), uniqueness collides on a shared element only, and find with a whole array on an
// indexed field still finds exactly what a scan finds (element lookup, then the filter).
test('multikey: index keys are array elements; whole-array equality on an indexed field finds what a scan finds', async () => {
  const { trace } = await runWorld({
    code: prelude + `
def handle():
    orders.create_index("tags")
    orders.insert_many([{"_id": 1, "tags": [1, 2]}, {"_id": 2, "tags": [2, 1]}, {"_id": 3, "tags": [[1, 2], 3]},
                        {"_id": 4, "tags": []}, {"_id": 5, "tags": [[]]}, {"_id": 6, "tags": 1}, {"_id": 7}])
    qs = [{"tags": [1, 2]}, {"tags": []}, {"tags": 1}, {"tags": {"$in": [[2, 1], 3]}}, {"tags": None}]
    found = [sorted(d["_id"] for d in orders.find(q)) for q in qs]
    scanned = [sorted(d["_id"] for d in orders.find({"$or": [q]})) for q in qs]
    aliases.create_index("tags", unique=True)
    aliases.insert_one({"_id": "x", "code": "x", "tags": ["a", "b"]})
    same = err(lambda: aliases.insert_one({"_id": "y", "code": "y", "tags": ["b"]}))
    return [found, scanned, same]
`, parts: [db()],
  })
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  const [found, scanned, same] = trace.response
  assert.deepStrictEqual(found, [[1, 3], [4, 5], [1, 2, 6], [2, 3], [7]])
  assert.deepStrictEqual(scanned, found)
  assert.match(same, /^DuplicateKeyError\(11000\): .*index: tags_1 dup key: \{ tags: 'b' \}/)
  const plans = trace.hops.filter((h) => h.operation === 'find').map((h) => h.detail.plan)
  assert.deepStrictEqual(plans.slice(0, 5), Array(5).fill('IXSCAN tags_1'))
})

// Why: review finding: a compound index over two arrays of one document filed their cross product; MongoDB refuses it
// with "cannot index parallel arrays" (171): WriteError on insert and update, BulkWriteError entry in insert_many,
// OperationFailure when create_index meets such a document. Fields under one shared array stay allowed.
test('compound index: parallel arrays are refused with 171 on insert, update and create_index; one shared array is fine', async () => {
  const r = await respond(`
def handle():
    orders.create_index([("a", 1), ("b", 1)])
    out = [err(lambda: orders.insert_one({"_id": 1, "a": [1, 2], "b": [3]})), orders.insert_one({"_id": 2, "a": [1, 2], "b": 3}).inserted_id,
           err(lambda: orders.update_one({"_id": 2}, {"$set": {"b": [4, 5]}})), orders.find_one({"_id": 2})["b"]]
    try:
        orders.insert_many([{"_id": 3, "a": 1}, {"_id": 4, "a": [1], "b": [2]}, {"_id": 5}])
    except BulkWriteError as e:
        out.append([x for w in e.details["writeErrors"] for x in (w["index"], w["code"])] + [e.details["nInserted"]])
    aliases.insert_one({"_id": "p", "x": [1], "y": [2], "items": [{"s": 1, "q": 2}, {"s": 3, "q": 4}]})
    out.append(err(lambda: aliases.create_index([("x", 1), ("y", 1)])))
    out.append(aliases.create_index([("items.s", 1), ("items.q", 1)]))
    return out
`)
  assert.strictEqual(r[0], 'WriteError(171): cannot index parallel arrays [b] [a]')
  assert.strictEqual(r[1], 2)
  assert.strictEqual(r[2], 'WriteError(171): cannot index parallel arrays [b] [a]')
  assert.strictEqual(r[3], 3)
  assert.deepStrictEqual(r[4], [1, 171, 1])
  assert.strictEqual(r[5], 'OperationFailure(171): Index build failed: cannot index parallel arrays [y] [x]')
  assert.strictEqual(r[6], 'items.s_1_items.q_1')
})

// Why: third-round review findings: compound keys were the cross product of each field's values over the whole
// document, so unique (a.x, a.y) on {a: [{x: 1, y: 2}, {x: 3, y: 4}]} also held (1, 4) and refused {a: [{x: 1, y: 4}]},
// and (items.s, items.q) on {items: [{s: [1, 2], q: 3}]} was refused as parallel arrays. MongoDB pairs fields under a
// shared array element by element and refuses (171) only two fields crossing different arrays. Lookups by the leading
// field must still find what a scan finds ($or forces the scan).
test('compound multikey: keys pair per shared array element; 171 only for different arrays; lookups match a scan', async () => {
  const { trace } = await runWorld({
    code: prelude + `
def handle():
    aliases.create_index([("a.x", 1), ("a.y", 1)], unique=True)
    aliases.insert_one({"_id": 1, "code": 1, "a": [{"x": 1, "y": 2}, {"x": 3, "y": 4}]})
    out = [aliases.insert_one({"_id": 2, "code": 2, "a": [{"x": 1, "y": 4}]}).inserted_id,
           err(lambda: aliases.insert_one({"_id": 3, "code": 3, "a": [{"x": 3, "y": 4}]}))]
    orders.create_index([("items.s", 1), ("items.q", 1)], unique=True)
    out.append(orders.insert_one({"_id": 10, "items": [{"s": [1, 2], "q": 3}]}).inserted_id)
    out.append(err(lambda: orders.insert_one({"_id": 11, "items": [{"s": [2], "q": 3}]})))
    out.append(orders.insert_one({"_id": 12, "items": [{"s": [2], "q": 4}]}).inserted_id)
    out.append(err(lambda: orders.insert_one({"_id": 13, "items": [{"s": [5, 6], "q": [7, 8]}]})))
    orders.create_index([("a", 1), ("b", 1)])
    out.append(err(lambda: orders.insert_one({"_id": 14, "a": [1], "b": [2]})))
    qs = [(aliases, {"a.x": 1}), (aliases, {"a.x": 1, "a.y": 4}), (aliases, {"a.x": 3, "a.y": 2}),
          (orders, {"items.s": 2}), (orders, {"items.s": 1, "items.q": 3})]
    out.append([sorted(d["_id"] for d in c.find(q)) for c, q in qs])
    out.append([sorted(d["_id"] for d in c.find({"$or": [q]})) for c, q in qs])
    return out
`, parts: [db()],
  })
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  const r = trace.response
  assert.strictEqual(r[0], 2)
  assert.match(r[1], /^DuplicateKeyError\(11000\): .*index: a\.x_1_a\.y_1 dup key: \{ a\.x: 3, a\.y: 4 \}/)
  assert.strictEqual(r[2], 10)
  assert.match(r[3], /^DuplicateKeyError\(11000\): .*dup key: \{ items\.s: 2, items\.q: 3 \}/)
  assert.strictEqual(r[4], 12)
  assert.strictEqual(r[5], 'WriteError(171): cannot index parallel arrays [q] [s]')
  assert.strictEqual(r[6], 'WriteError(171): cannot index parallel arrays [b] [a]')
  assert.deepStrictEqual(r[7], [[1, 2], [1, 2], [1], [10, 12], [10]])
  assert.deepStrictEqual(r[8], r[7])
  const plans = trace.hops.filter((h) => h.operation === 'find').map((h) => h.detail.plan)
  assert.deepStrictEqual(plans.slice(0, 5), ['IXSCAN a.x_1_a.y_1', 'IXSCAN a.x_1_a.y_1', 'IXSCAN a.x_1_a.y_1',
    'IXSCAN items.s_1_items.q_1', 'IXSCAN items.s_1_items.q_1'])
})

// Why: pymongo raises DocumentTooLarge client-side while batching and never sends the later batches, ordered or not;
// the documents before it stay written, nothing after it is, and a duplicate hit before it is still counted.
test('insert_many: an oversized document ends the call in both modes; earlier documents stay, later ones are not sent', async () => {
  const { trace, result } = await runWorld({
    code: prelude + `
def handle():
    big = {"_id": "big", "pad": "x" * (1024 * 1024)}
    out = [err(lambda: orders.insert_many([{"_id": "u1"}, {"_id": "u1"}, big, {"_id": "u2"}], ordered=False)),
           err(lambda: orders.insert_many([{"_id": "v1"}, big, {"_id": "v2"}], ordered=False)),
           err(lambda: orders.insert_many([{"_id": "w1"}, big, {"_id": "w2"}]))]
    out.append(sorted(d["_id"] for d in orders.find()))
    return out
`, parts: [db()],
  })
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  const r = trace.response
  for (const m of r.slice(0, 3)) assert.match(m, /^DocumentTooLarge: BSON document too large/)
  assert.deepStrictEqual(r[3], ['u1', 'v1', 'w1'])
  assert.strictEqual(result.part_stats.orders_db.duplicate_key_errors, 1)
})

// ---- values -----------------------------------------------------------------------------------------------------

// Why: BSON's rules surface in the reader's line: dates come back naive UTC with milliseconds, a Decimal or a date
// cannot be encoded, an int past 8 bytes overflows, and a document over the 1 MiB limit (24 section 4.2) is refused.
test('values: datetimes round-trip as naive UTC milliseconds; Decimal, date, huge ints and 1 MiB documents are refused', async () => {
  const r = await respond(`
from decimal import Decimal
def handle():
    aware = datetime.datetime(2026, 5, 1, 12, 0, 0, 123456, tzinfo=datetime.timezone(datetime.timedelta(hours=5, minutes=30)))
    orders.insert_one({"_id": "d", "at": aware})
    got = orders.find_one("d")["at"]
    return [got.isoformat(), got.tzinfo is None, isinstance(got, datetime.datetime),
            err(lambda: orders.insert_one({"p": Decimal("1.5")})), err(lambda: orders.insert_one({"d": datetime.date(2026, 1, 1)})),
            err(lambda: orders.insert_one({"n": 2 ** 64})), err(lambda: orders.insert_one({"big": "x" * (1024 * 1024)})),
            isinstance(DocumentTooLarge("x"), InvalidDocument), orders.count_documents({})]
`)
  assert.deepStrictEqual(r.slice(0, 3), ['2026-05-01T06:30:00.123000', true, true])
  assert.match(r[3], /^InvalidDocument: cannot encode object: Decimal\('1.5'\)/)
  assert.match(r[4], /^InvalidDocument: cannot encode object: .*date\(2026, 1, 1\), of type/)
  assert.strictEqual(r[5], 'OverflowError: MongoDB can only handle up to 8-byte ints')
  assert.match(r[6], /^DocumentTooLarge: BSON document too large \(\d+ bytes\) - the connected server supports BSON document sizes up to 1048576 bytes\.$/)
  assert.deepStrictEqual(r.slice(7), [true, 1])
})

// ---- time to live -----------------------------------------------------------------------------------------------

// Why: Decision 5: a document is gone at its TTL time (date field + expire_after_seconds) for every read; 1 ms before
// it is there. Both the file's ttl and create_index(expireAfterSeconds=...) work; a non-date value never expires.
test('TTL: alive 1 ms before the date plus expire_after_seconds, gone at it; create_index TTL; non-dates never expire', async () => {
  const code = prelude + `
sessions = docs("sessions")
def write():
    now = datetime.datetime.now()
    sessions.insert_many([{"_id": "a", "seen": now}, {"_id": "b", "seen": "not a date"}])
    orders.create_index("made", expireAfterSeconds=5)
    orders.insert_one({"_id": "o", "made": now})
def look():
    return [sessions.find_one("a") is not None, sessions.find_one("b") is not None, orders.find_one("o") is not None]
`
  const { traces, result } = await runWorld({
    code, parts: [db()], latency: NO_LATENCY,
    calls: [{ module: 'app', function: 'write' }, { module: 'app', function: 'look', advance_ms: 4999 },
      { module: 'app', function: 'look', advance_ms: 1 }, { module: 'app', function: 'look', advance_ms: 4999 },
      { module: 'app', function: 'look', advance_ms: 1 }],
  })
  assert.deepStrictEqual(traces.slice(1).map((t) => t.response), [[true, true, true], [true, true, false], [true, true, false], [false, true, false]])
  assert.strictEqual(result.part_stats.orders_db.expired_docs, 2)
})

// ---- errors and wiring ------------------------------------------------------------------------------------------

// Why: methods outside the subset say "not available" (code 115), max_time_ms gives ExecutionTimeout 50, and the
// pymongo error tree lets `except PyMongoError` / `except ConnectionFailure` catch what they catch at work.
test('errors: refused methods, max_time_ms ExecutionTimeout, and the pymongo class tree', async () => {
  const r = await respond(`
def handle():
    seed()
    return [err(lambda: orders.watch()), err(lambda: list(orders.find().max_time_ms(1))),
            issubclass(ServerSelectionTimeoutError, AutoReconnect), issubclass(NetworkTimeout, ConnectionFailure),
            issubclass(DuplicateKeyError, WriteError), issubclass(ExecutionTimeout, OperationFailure),
            hasattr(orders, "no_such_method")]
`)
  assert.match(r[0], /^OperationFailure\(115\): watch\(\) is not available in the simulated document database/)
  assert.strictEqual(r[1], 'ExecutionTimeout(50): operation exceeded time limit')
  assert.deepStrictEqual(r.slice(2, 6), [true, true, true, true])
  assert.strictEqual(r[6], false)
})

// Why: review findings: maxTimeMS 0 means no limit in MongoDB (it was failing every query at once), a negative value
// is refused client-side with ValueError like pymongo, and insert_many batches like pymongo's _batched_op_msg_impl:
// the documents before an oversized one are written, then DocumentTooLarge stops the rest.
test('max_time_ms 0 is no limit, negative is ValueError; insert_many writes the documents before an oversized one', async () => {
  const r = await respond(`
def handle():
    seed()
    big = {"_id": "big", "pad": "x" * (1024 * 1024)}
    return [len(list(orders.find().max_time_ms(0))), len(list(orders.find({}, max_time_ms=0))),
            err(lambda: orders.find().max_time_ms(-1)),
            err(lambda: orders.insert_many([{"_id": "ok1"}, big, {"_id": "ok2"}])),
            sorted(d["_id"] for d in orders.find({"_id": {"$in": ["ok1", "ok2", "big"]}}))]
`)
  assert.deepStrictEqual(r.slice(0, 2), [4, 4])
  assert.strictEqual(r[2], 'ValueError: max_time_ms must be greater than or equal to 0')
  assert.match(r[3], /^DocumentTooLarge: BSON document too large/)
  assert.deepStrictEqual(r[4], ['ok1'])
})

// Why: `docs(name)` resolves a declared collection, the part itself as a Database (`db["c"]`, `db.c`), and an
// undeclared collection on the only document part (MongoDB creates collections on first write).
test('wiring: a collection by name, the database by part name, undeclared collections, ConfigurationError when none fits', async () => {
  const { trace } = await runWorld({
    code: prelude + `
def handle():
    d = docs("orders_db")
    d["carts"].insert_one({"_id": 1})
    return [d.carts.find_one(1), docs("carts").find_one(1), d.orders.full_name, docs("nothing").find_one({}),
            err(lambda: docs("other_db"))]
`, parts: [db()],
  })
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  assert.deepStrictEqual(trace.response.slice(0, 4), [{ _id: 1 }, { _id: 1 }, 'orders_db.orders', null])
  assert.strictEqual(trace.response[4], 'ok') // one document part: any name is a collection on it
  const two = await runWorld({
    code: prelude + 'def handle():\n    return err(lambda: docs("carts"))\n',
    parts: [db(), docsPart('other_db', 'collections:\n  baskets: {}\n')],
  })
  assert.match(two.trace.response, /^ConfigurationError: there is no document database with a collection called 'carts'/)
  const clash = await runWorld({
    code: 'from katta import docs, ConfigurationError\ndef handle():\n    try:\n        docs("orders")\n    except ConfigurationError as e:\n        return str(e)\n',
    parts: [db(), docsPart('other_db', 'collections:\n  orders: {}\n')],
  })
  assert.match(clash.trace.response, /collection 'orders' is declared in two document databases \(orders_db, other_db\)/)
})

// ---- faults -----------------------------------------------------------------------------------------------------

// Why: a stopped server costs pymongo's serverSelectionTimeoutMS (30 s) and raises ServerSelectionTimeoutError; data
// survives a restart; a slow one past the 5 s socket timeout raises NetworkTimeout and the write does not happen.
test('faults: kill gives ServerSelectionTimeoutError after 30 s, restart keeps data; slow past 5 s gives NetworkTimeout', async () => {
  const code = prelude + `
def put(v):
    try:
        orders.insert_one({"_id": v})
        return "ok"
    except ConnectionFailure as e:
        return [type(e).__name__, str(e)]
def count():
    return orders.count_documents({})
`
  const { traces } = await runWorld({
    code, parts: [db()],
    calls: [{ module: 'app', function: 'put', args: ['a'] },
      { module: 'app', function: 'put', args: ['b'], actions: [{ part: 'orders_db', action: 'kill' }] },
      { module: 'app', function: 'count', actions: [{ part: 'orders_db', action: 'restart' }] },
      { module: 'app', function: 'put', args: ['c'], actions: [{ part: 'orders_db', action: 'slow', args: { extra_ms: 5000 } }] },
      { module: 'app', function: 'count', actions: [{ part: 'orders_db', action: 'slow', args: { extra_ms: 0 } }] }],
  })
  assert.deepStrictEqual(traces[1].response, ['ServerSelectionTimeoutError', 'orders_db:27017: [Errno 111] Connection refused, Timeout: 30.0s'])
  assert.strictEqual(traces[1].hops[1].end_ms - traces[1].hops[1].start_ms, 30000)
  assert.strictEqual(traces[2].response, 1)
  assert.deepStrictEqual(traces[3].response, ['NetworkTimeout', 'orders_db:27017: timed out'])
  assert.strictEqual(traces[3].hops[1].end_ms - traces[3].hops[1].start_ms, 5000)
  assert.strictEqual(traces[4].response, 1)
})

// Why: snapshot shows contents in MongoDB's extended JSON ($oid, $date); flush empties documents but keeps the
// collections and their indexes, so a unique index still holds afterwards.
test('Stateful: snapshot in extended JSON with indexes; flush empties documents and keeps indexes working', async () => {
  const code = prelude + `
def fill():
    aliases.insert_one({"code": "x", "at": datetime.datetime(2026, 1, 2)})
def after():
    aliases.insert_one({"code": "y"})
    return err(lambda: aliases.insert_one({"code": "y"}))[:20]
`
  const { result, traces } = await runWorld({
    code, parts: [db()],
    calls: [{ module: 'app', function: 'fill' },
      { actions: [{ part: 'orders_db', action: 'snapshot' }, { part: 'orders_db', action: 'flush' }, { part: 'orders_db', action: 'snapshot' }] },
      { module: 'app', function: 'after' }],
  })
  const [before, , emptied] = result.action_results.map((a) => a.result)
  const doc = before.collections.aliases.documents[0]
  assert.match(doc._id.$oid, /^[0-9a-f]{24}$/)
  assert.deepStrictEqual([doc.code, doc.at], ['x', { $date: '2026-01-02T00:00:00.000Z' }])
  assert.deepStrictEqual(before.collections.aliases.indexes.map((i) => [i.name, i.unique]), [['code_1', true]])
  assert.deepStrictEqual(before.collections.orders.indexes.map((i) => [i.name, i.unique]), [['user_1_created_-1', false]])
  assert.deepStrictEqual(emptied.collections.aliases.documents, [])
  assert.strictEqual(traces[1].response, 'DuplicateKeyError(11')
})

// ---- the file ---------------------------------------------------------------------------------------------------

// Why: a broken `<name>.yaml` must stop the world with the line of the mistake, each rule its message.
const BAD_FILES = [
  ['an unknown collection field', 'collections:\n  orders:\n    shards: 2\n', 3, /unknown field 'shards'/],
  ['a bad index direction', 'collections:\n  orders:\n    indexes:\n      - keys: {user: 2}\n', 4, /direction of 'user' must be 1 or -1/],
  ['an index without keys', 'collections:\n  orders:\n    indexes:\n      - unique: true\n', 4, /each index is/],
  ['a non-boolean unique', 'collections:\n  orders:\n    indexes:\n      - keys: {a: 1}\n        unique: yes please\n', 5, /unique must be true or false/],
  ['a bad ttl', 'collections:\n  s:\n    ttl: {field: seen}\n', 3, /ttl is \{field/],
  ['a $ in a collection name', 'collections:\n  "a$b": {}\n', 2, /collection name/],
  ['an unknown top-level setting', 'collections: {}\nreplicas: 2\n', 2, /unknown setting 'replicas'/],
  // Why: review finding: MongoDB keeps one index per key pattern (create_index answers 85), so the file may not either.
  ['the same keys twice', 'collections:\n  orders:\n    indexes:\n      - keys: {a: 1}\n      - keys: {a: 1}\n        name: again\n', 5,
    /index 'again' has the same keys as 'a_1'/],
]
for (const [label, text, line, message] of BAD_FILES) {
  test(`file: ${label} is refused with its line`, async () => {
    const v = await fileRefusal(text)
    assert.strictEqual(v.file, 'orders_db.yaml')
    assert.strictEqual(v.line, line)
    assert.match(v.message, message)
  })
}

// ---- latency and determinism ------------------------------------------------------------------------------------

// Why: hop costs come from capacity.yaml (read 2 ms, write 5 ms), never from numbers in Python.
test('latency: reads and writes cost the capacity.yaml numbers', async () => {
  assert.deepStrictEqual([table['document-database'].read_ms, table['document-database'].write_ms], [2, 5])
  const { trace } = await runWorld({ code: prelude + 'def handle():\n    orders.insert_one({"a": 1})\n    orders.find_one({"a": 1})\n', parts: [db()] })
  const hops = trace.hops.filter((h) => h.part === 'orders_db')
  assert.deepStrictEqual(hops.map((h) => [h.operation, h.end_ms - h.start_ms]), [['insert_one', 5], ['find', 2]])
})

// Why: ObjectIds come from the simulated clock and the seed, so the same seed gives the same ids and trace, and a
// different seed gives different ids.
test('determinism: the same seed gives identical ObjectIds and traces; another seed changes the ids', async () => {
  const code = prelude + `
def handle():
    ids = [str(orders.insert_one({"n": i, "user": "u%d" % (i % 3)}).inserted_id) for i in range(5)]
    orders.update_many({"user": "u1"}, {"$inc": {"n": 10}})
    return [ids, [d["n"] for d in orders.find({}).sort("n", -1)]]
`
  const run = (seed) => runWorld({ code, parts: [db()], seed })
  const [a, b, c] = [await run(3), await run(3), await run(4)]
  assert.strictEqual(JSON.stringify(a.result), JSON.stringify(b.result))
  assert.notDeepStrictEqual(a.trace.response[0], c.trace.response[0])
  assert.deepStrictEqual(a.trace.response[0].map((id) => id.slice(0, 8)), Array(5).fill('6955b900'))
})
