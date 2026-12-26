// tests: `katta.azure` for Azure Cosmos DB for NoSQL (plan section 13): the SDK's clients over the document part,
// with its SQL dialect, partition keys, ETags, batches, change feed and errors. No cloud is called.
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const K = require('./judge2LldKit')
const { buildDesign } = require('../judge2/lld/build/build')

const LIST = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'judge2', 'lld', 'cloud', 'ops', 'azure.json'), 'utf8')).services

// one container by user, one keyed by id, one hierarchical with TTL and a composite index
const DB = `collections:
  orders:
    partition_key: /userId
    unique_keys: [[/code]]
  people:
    partition_key: /id
  events:
    partition_key: [/tenant, /user]
    default_ttl: 60
    composite_indexes: [[/kind, /n desc]]
`
const parts = () => [{ ...K.docsPart('db', DB), component: 'azure.cosmos-db' }]

const PRELUDE = `from katta.azure import (CosmosClient, PartitionKey, exceptions, MatchConditions, NonePartitionKeyValue,
    CosmosBatchOperationError, HttpResponseError, ResourceNotFoundError, DefaultAzureCredential)

client = CosmosClient("https://shop.documents.azure.com:443/", DefaultAzureCredential())
database = client.get_database_client("shop")
orders = database.get_container_client("orders")
people = database.get_container_client("people")
events = database.get_container_client("events")

def status(call):
    try:
        call()
    except exceptions.CosmosHttpResponseError as e:
        return e.status_code
    except CosmosBatchOperationError as e:
        return e.status_code
    return None

def q(container, text, **kw):
    kw.setdefault("enable_cross_partition_query", True)
    return list(container.query_items(text, **kw))

def seed():
    for i, (user, total, tags) in enumerate([("ann", 30, ["a", "b"]), ("ann", 10, []), ("bo", 20, ["b"])]):
        orders.create_item({"id": f"o{i}", "userId": user, "code": f"c{i}", "total": total, "tags": tags,
                            "at": {"city": "Pune" if user == "ann" else "Delhi"}})
`

// one request of reader code; fails the test on a world or request error
async function respond(body, opts = {}) {
  const code = `${PRELUDE}\ndef handle():\n${body.trim().split('\n').map((l) => `    ${l}`).join('\n')}\n`
  const { trace, result } = await K.runWorld({ code, parts: parts(), ...opts })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return trace.response
}

// Why one line per operation: a method that only exists and crashes when called would pass the signature check
const CALLS = {
  'CosmosClient.get_database_client': 'database.get_container_client("orders")',
  'CosmosClient.query_databases': 'assert [d["id"] for d in client.query_databases("SELECT * FROM d")] == ["db"]',
  'DatabaseProxy.get_container_client': 'assert database.get_container_client("people").id == "people"',
  'DatabaseProxy.get_user_client': 'user = database.get_user_client("u")',
  'DatabaseProxy.list_users': 'assert list(database.list_users()) == []',
  'DatabaseProxy.query_users': 'assert list(database.query_users("SELECT * FROM u")) == []',
  'DatabaseProxy.query_containers': 'assert [c["id"] for c in database.query_containers("SELECT * FROM c WHERE c.id != @x", [{"name": "@x", "value": "events"}])] == ["orders", "people"]',
  'UserProxy.query_permissions': 'assert list(user.query_permissions("SELECT * FROM p")) == []',
  'UserProxy.read': 'assert status(user.read) == 404',
  'ContainerProxy.create_item': 'made = orders.create_item({"id": "x", "userId": "ann", "code": "x"})',
  'ContainerProxy.read_item': 'assert orders.read_item("x", "ann")["_etag"] == made["_etag"]',
  'ContainerProxy.upsert_item': 'orders.upsert_item({"id": "y", "userId": "ann", "code": "y"})',
  'ContainerProxy.replace_item': 'orders.replace_item("x", {"id": "x", "userId": "ann", "code": "x2"}, etag=made["_etag"], match_condition=MatchConditions.IfNotModified)',
  'ContainerProxy.patch_item': 'assert orders.patch_item("x", "ann", [{"op": "add", "path": "/n", "value": 1}])["n"] == 1',
  'ContainerProxy.execute_item_batch': 'assert [r["statusCode"] for r in orders.execute_item_batch([("read", ("x",)), ("delete", ("y",))], "ann")] == [200, 204]',
  'ContainerProxy.query_items': 'assert q(orders, "SELECT VALUE c.id FROM c") == ["x"]',
  'ContainerProxy.read_all_items': 'assert [i["id"] for i in orders.read_all_items(max_item_count=1)] == ["x"]',
  'ContainerProxy.read_items': 'assert [i["id"] for i in orders.read_items([("x", "ann"), ("gone", "bo")])] == ["x"]',
  'ContainerProxy.query_items_change_feed': 'assert [i["id"] for i in orders.query_items_change_feed(start_time="Beginning")] == ["x"]',
  'ContainerProxy.read_feed_ranges': 'ranges = list(orders.read_feed_ranges())',
  'ContainerProxy.feed_range_from_partition_key': 'ann = orders.feed_range_from_partition_key("ann")',
  'ContainerProxy.is_feed_range_subset': 'assert orders.is_feed_range_subset(ranges[0], ann) and not orders.is_feed_range_subset(ann, ranges[0])',
  'ContainerProxy.get_latest_session_token': 'assert orders.get_latest_session_token([(ann, "0:-1#3"), (ann, "0:-1#9")], ann) == "0:-1#9"',
  'ContainerProxy.list_conflicts': 'assert list(orders.list_conflicts()) == []',
  'ContainerProxy.query_conflicts': 'assert list(orders.query_conflicts("SELECT * FROM c")) == []',
  'ContainerProxy.get_conflict': 'assert status(lambda: orders.get_conflict("z", "ann")) == 404',
  'ContainerProxy.semantic_rerank': 'assert status(lambda: orders.semantic_rerank(context="a", documents=["b"])) == 400',
  'ScriptsProxy.execute_stored_procedure': 'assert status(lambda: orders.scripts.execute_stored_procedure("p", partition_key="ann", params=[])) == 400',
  'ScriptsProxy.get_stored_procedure': 'assert status(lambda: orders.scripts.get_stored_procedure("p")) == 404',
  'ScriptsProxy.get_user_defined_function': 'assert status(lambda: orders.scripts.get_user_defined_function("f")) == 404',
  'ScriptsProxy.list_stored_procedures': 'assert list(orders.scripts.list_stored_procedures()) == []',
  'ScriptsProxy.list_user_defined_functions': 'assert list(orders.scripts.list_user_defined_functions()) == []',
  'ScriptsProxy.query_stored_procedures': 'assert list(orders.scripts.query_stored_procedures("SELECT * FROM c")) == []',
  'ScriptsProxy.query_triggers': 'assert list(orders.scripts.query_triggers("SELECT * FROM c")) == []',
  'ScriptsProxy.query_user_defined_functions': 'assert list(orders.scripts.query_user_defined_functions("SELECT * FROM c")) == []',
  'ContainerProxy.delete_item': 'orders.delete_item("x", partition_key="ann")',
  'ContainerProxy.delete_all_items_by_partition_key': 'orders.create_item({"id": "z", "userId": "ann"}); orders.delete_all_items_by_partition_key("ann"); assert q(orders, "SELECT * FROM c") == []',
}

// Why: the list is the truth about what there is to run
test('every run-time Cosmos DB operation runs', async () => {
  const wanted = LIST['azure.cosmos-db'].operations.filter((o) => o.use === 'run-time').map((o) => o.name)
  assert.deepStrictEqual(Object.keys(CALLS).sort(), wanted.sort())
  await respond(`${Object.values(CALLS).join('\n')}\nreturn "ok"`)
})

// Why: status codes and classes are what copied error handling reads
test('items: ids, partition keys, ETags, unique keys, sizes and their errors', async () => {
  const out = await respond(`
seed()
one = orders.read_item("o0", "ann")
assert status(lambda: orders.create_item({"id": "o0", "userId": "ann", "code": "new"})) == 409
assert status(lambda: orders.read_item("o0", "bo")) == 404
# the same id in another partition is another item; a unique key holds inside a partition only
orders.create_item({"id": "o0", "userId": "bo", "code": "c0"})
assert status(lambda: orders.create_item({"id": "o9", "userId": "ann", "code": "c0"})) == 409
orders.upsert_item({**one, "total": 31})
assert status(lambda: orders.replace_item("o0", {**one, "total": 1}, etag=one["_etag"], match_condition=MatchConditions.IfNotModified)) == 412
assert orders.read_item("o0", "ann")["total"] == 31
assert orders.read_item("o0", "ann", etag=orders.read_item("o0", "ann")["_etag"], match_condition=MatchConditions.IfModified) == {}
assert status(lambda: orders.replace_item("nope", {"id": "nope", "userId": "ann"})) == 404
assert status(lambda: orders.create_item({"userId": "ann"})) == 400
assert status(lambda: orders.create_item({"id": "a" * 1024, "userId": "ann"})) == 400
assert status(lambda: orders.create_item({"id": "big", "userId": "ann", "x": "y" * (2 * 1024 * 1024)})) == 413
orders.create_item({"id": "large", "userId": "ann", "code": "l", "x": "y" * (2 * 1024 * 1024 - 100)})
for bad in ("a/b", "a#b", "end "):
    try:
        orders.create_item({"id": bad, "userId": "ann"})
        raise AssertionError(bad)
    except ValueError:
        pass
try:
    orders.read_item("gone", "ann")
except ResourceNotFoundError as e:
    message = str(e)
assert status(lambda: database.get_container_client("nothing").read_item("a", "a")) == 404
auto = orders.create_item({"userId": "cy", "code": "a"}, enable_automatic_id_generation=True)
assert len(auto["id"]) == 36
orders.create_item({"id": "nopk", "code": "n"})
assert orders.read_item("nopk", NonePartitionKeyValue)["code"] == "n"
return [sorted(one), message.startswith("Status code: 404")]
`)
  assert.deepStrictEqual(out, [['_attachments', '_etag', '_rid', '_self', '_ts', 'at', 'code', 'id', 'tags', 'total', 'userId'], true])
})

// Why: patch and batch are all-or-nothing, the property a design relies on
test('patch operations and transactional batches', async () => {
  const out = await respond(`
seed()
item = orders.patch_item("o0", "ann", [
    {"op": "add", "path": "/tags/-", "value": "z"}, {"op": "set", "path": "/tags/0", "value": "A"},
    {"op": "incr", "path": "/total", "value": 5}, {"op": "incr", "path": "/seen", "value": 1},
    {"op": "replace", "path": "/at/city", "value": "Goa"}, {"op": "remove", "path": "/code"},
    {"op": "move", "from": "/seen", "path": "/at/seen"}])
assert status(lambda: orders.patch_item("o0", "ann", [{"op": "replace", "path": "/no", "value": 1}])) == 400
assert status(lambda: orders.patch_item("o0", "ann", [{"op": "set", "path": "/userId", "value": "x"}])) == 400
assert status(lambda: orders.patch_item("o0", "ann", [{"op": "incr", "path": "/total", "value": 1}], filter_predicate="FROM c WHERE c.total > 100")) == 412
before = orders.read_item("o1", "ann")
try:
    orders.execute_item_batch([("patch", ("o1", [{"op": "set", "path": "/total", "value": 99}])),
                               ("delete", ("o0",)), ("create", ({"id": "o1", "userId": "ann"},))], "ann")
except CosmosBatchOperationError as e:
    failed = [e.error_index, e.status_code, [r["statusCode"] for r in e.operation_responses]]
assert orders.read_item("o1", "ann") == before and orders.read_item("o0", "ann")["total"] == 35
assert [c["id"] for c in orders.query_items_change_feed(start_time="Beginning")] == ["o1", "o2", "o0"]
assert status(lambda: orders.execute_item_batch([("create", ({"id": "q", "userId": "bo"},))], "ann")) == 400
assert status(lambda: orders.execute_item_batch([("read", ("o0",))] * 101, "ann")) == 400
done = orders.execute_item_batch([("create", ({"id": "n", "userId": "ann", "code": "n"},)),
                                  ("upsert", ({"id": "n", "userId": "ann", "code": "n2"},)),
                                  ("replace", ("n", {"id": "n", "userId": "ann", "code": "n3"}))], "ann")
assert [r["statusCode"] for r in done] == [201, 200, 200]
return [item["tags"], item["total"], item["at"], "code" in item, failed]
`)
  assert.deepStrictEqual(out, [['A', 'b', 'z'], 35, { city: 'Goa', seen: 1 }, false, [2, 409, [424, 424, 409]]])
})

// Why: the dialect is what most reader code is made of
test('the SQL dialect', async () => {
  const out = await respond(`
seed()
p = [{"name": "@u", "value": "ann"}, {"name": "@n", "value": 1}]
return [
    q(orders, "SELECT c.id, c.total AS t, c.at.city, c.total * 2, c.none FROM c WHERE c.userId = @u AND c.total > @n ORDER BY c.total", parameters=p),
    q(orders, "SELECT VALUE c.id FROM c ORDER BY c.total DESC OFFSET 1 LIMIT 1"),
    q(orders, "SELECT TOP 2 VALUE UPPER(c.userId) FROM c ORDER BY c.id"),
    q(orders, "SELECT DISTINCT VALUE c.userId FROM c"),
    q(orders, "SELECT VALUE COUNT(1) FROM c"),
    q(orders, "SELECT COUNT(1) AS n, SUM(c.total) AS s, AVG(c.total) AS a, MIN(c.total) AS lo, MAX(c.total) AS hi FROM c"),
    q(orders, "SELECT c.userId, COUNT(1) AS n, SUM(c.total) AS s FROM c GROUP BY c.userId"),
    q(orders, "SELECT c.id, t FROM c JOIN t IN c.tags WHERE t = 'b'"),
    q(orders, "SELECT VALUE c.id FROM c WHERE ARRAY_CONTAINS(c.tags, 'a') OR c.at.city IN ('Delhi') AND c.total BETWEEN 1 AND 100"),
    q(orders, "SELECT VALUE c.id FROM c WHERE EXISTS(SELECT VALUE t FROM t IN c.tags WHERE t = 'a')"),
    q(orders, "SELECT VALUE ARRAY_LENGTH(c.tags) FROM c WHERE c.id = 'o0'"),
    q(orders, "SELECT VALUE c.id FROM c WHERE c.at.city LIKE 'Pu%' AND STARTSWITH(c.id, 'o') AND CONTAINS(c.code, 'C', true)"),
    q(orders, "SELECT VALUE c.id FROM c WHERE c.total != 'x' OR c.missing = null"),
    q(orders, "SELECT VALUE c.id FROM c WHERE NOT IS_DEFINED(c.missing) AND (c.missing ?? 1) = 1 ? c.total > 25 : false"),
    q(orders, "SELECT VALUE {'u': c.userId, 'tags': [c.tags[0]], 's': CONCAT(c.id, '-', c.code)} FROM root c WHERE c.id = 'o2'"),
    q(orders, "SELECT * FROM c WHERE c.id = 'o2'")[0]["userId"],
    q(orders, "SELECT VALUE t FROM t IN c.tags"),
    status(lambda: q(orders, "SELECT VALUE udf.f(c) FROM c")),
    status(lambda: q(orders, "SELECT * FROM c ORDER BY c.userId, c.total")),
    status(lambda: q(orders, "SELECT c.userId, c.id FROM c GROUP BY c.userId")),
    status(lambda: q(orders, "SELEC * FROM c")),
    status(lambda: q(orders, "SELECT * FROM c WHERE d.x = 1")),
    status(lambda: q(orders, "SELECT * FROM c WHERE c.id = @missing")),
]
`)
  assert.deepStrictEqual(out, [
    [{ id: 'o1', t: 10, city: 'Pune', $1: 20 }, { id: 'o0', t: 30, city: 'Pune', $1: 60 }],
    ['o2'], ['ANN', 'ANN'], ['ann', 'bo'], [3], [{ n: 3, s: 60, a: 20, lo: 10, hi: 30 }],
    [{ userId: 'ann', n: 2, s: 40 }, { userId: 'bo', n: 1, s: 20 }],
    [{ id: 'o0', t: 'b' }, { id: 'o2', t: 'b' }], ['o0', 'o2'], ['o0'], [2], ['o0', 'o1'],
    // different types compare as undefined: neither != nor = null keeps a row
    [], ['o0'], [{ u: 'bo', tags: ['b'], s: 'o2-c2' }], 'bo', ['a', 'b', 'b'],
    400, 400, 400, 400, 400, 400,
  ])
})

// Why: the cross-partition rule, paging and hierarchical keys are what a partitioned design turns on
test('partitions, cross-partition queries, paging, hierarchical keys and TTL', async () => {
  const out = await respond(`
seed()
def one(**kw):
    return [i["id"] for i in orders.query_items("SELECT * FROM c", **kw)]
assert status(lambda: one(enable_cross_partition_query=False)) == 400
assert len(one()) == 3
assert one(partition_key="ann") == ["o0", "o1"]
assert [i["id"] for i in orders.query_items("SELECT * FROM c WHERE c.userId = 'bo'")] == ["o2"]
pages = orders.query_items("SELECT VALUE c.id FROM c", enable_cross_partition_query=True, max_item_count=2).by_page()
first = list(next(pages))
token = pages.continuation_token
# a delete between two pages skips nothing
orders.delete_item("o0", "ann")
rest = list(orders.query_items("SELECT VALUE c.id FROM c", enable_cross_partition_query=True, max_item_count=2).by_page(token).__next__())
sorted_pages = [list(p) for p in orders.query_items("SELECT VALUE c.total FROM c ORDER BY c.total", enable_cross_partition_query=True, max_item_count=1).by_page()]
events.create_item({"id": "e1", "tenant": "t", "user": "u", "kind": "a", "n": 1})
events.create_item({"id": "e2", "tenant": "t", "user": "v", "kind": "a", "n": 2, "ttl": -1})
events.create_item({"id": "e3", "tenant": "s", "user": "u", "kind": "a", "n": 3, "ttl": 600})
assert events.read_item("e1", ["t", "u"])["n"] == 1
assert status(lambda: events.read_item("e1", "t")) == 400
prefix = [i["id"] for i in events.query_items("SELECT * FROM c", partition_key=["t"])]
both = [i["id"] for i in events.query_items("SELECT * FROM c ORDER BY c.kind, c.n DESC", enable_cross_partition_query=True)]
import time
time.sleep(60)
left = [i["id"] for i in events.query_items("SELECT * FROM c", enable_cross_partition_query=True)]
return [first, rest, sorted_pages, prefix, both, left]
`)
  assert.deepStrictEqual(out, [['o0', 'o1'], ['o2'], [[10], [20]], ['e1', 'e2'], ['e3', 'e2', 'e1'], ['e2', 'e3']])
})

// Why: a feed consumer keeps the token and comes back for what changed since
test('the change feed: latest version, from now, by partition, with its continuation token', async () => {
  const out = await respond(`
seed()
def feed(**kw):
    ids = [i["id"] for i in orders.query_items_change_feed(**kw)]
    return ids, orders.client_connection.last_response_headers["etag"]
now, mark = feed()
orders.upsert_item({"id": "o0", "userId": "ann", "code": "c0", "total": 1})
orders.create_item({"id": "o3", "userId": "bo", "code": "c3"})
orders.patch_item("o0", "ann", [{"op": "set", "path": "/total", "value": 2}])
orders.delete_item("o1", "ann")
since, mark2 = feed(continuation=mark)
everything, _ = feed(start_time="Beginning")
bo, _ = feed(start_time="Beginning", partition_key="bo")
ranged, _ = feed(start_time="Beginning", feed_range=orders.feed_range_from_partition_key("bo"))
pages = orders.query_items_change_feed(start_time="Beginning", max_item_count=2).by_page()
paged = [[i["id"] for i in p] for p in pages]
assert status(lambda: orders.query_items_change_feed(mode="AllVersionsAndDeletes")) == 400
return [now, since, feed(continuation=mark2)[0], everything, bo, ranged, paged]
`)
  assert.deepStrictEqual(out, [[], ['o3', 'o0'], [], ['o2', 'o3', 'o0'], ['o2', 'o3'], ['o2', 'o3'], [['o2', 'o3'], ['o0']]])
})

// ---- one store with the generic client -----------------------------------------------------------------------------

// Why: one part holds one set of documents, whichever library wrote them: `id` is `_id`
test('docs() and the Cosmos client read and write the same documents', async () => {
  const out = await respond(`
from katta import docs, ObjectId, DuplicateKeyError, OperationFailure
m = docs("db")
orders.create_item({"id": "a", "userId": "ann", "code": "1"})
m.orders.insert_one({"_id": "b", "userId": "ann", "code": "2"})
m.orders.insert_one({"_id": "a", "userId": "bo", "code": "3"})
generated = m.orders.insert_one({"userId": "cy", "code": "4"}).inserted_id
assert orders.read_item("b", "ann")["code"] == "2"
assert orders.read_item(str(generated), "cy")["code"] == "4"
assert sorted(d["userId"] for d in m.orders.find({"_id": "a"})) == ["ann", "bo"]
m.orders.update_one({"_id": "b"}, {"$set": {"code": "9"}})
found = q(orders, "SELECT VALUE c.id FROM c WHERE c.code = '9'")
dup = []
for bad in (lambda: m.orders.insert_one({"_id": "a", "userId": "ann"}), lambda: m.orders.insert_one({"_id": "z", "userId": "ann", "code": "1"})):
    try:
        bad()
    except DuplicateKeyError:
        dup.append(True)
try:
    m.orders.update_one({"_id": "b"}, {"$set": {"userId": "moved"}})
except OperationFailure as e:
    dup.append(e.code)
m.orders.delete_one({"_id": "b"})
return [found, dup, status(lambda: orders.read_item("b", "ann")), m.orders.count_documents({})]
`)
  assert.deepStrictEqual(out, [['b'], [true, true, 66], 404, 3])
})

// Why: a facade that priced differently would make a design pass or fail by the library it chose
test('point operations cost what the generic client costs, and a query says what it read', async () => {
  const run = async (code) => {
    const { trace } = await K.runWorld({ code, parts: parts() })
    assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
    return trace.hops.map((h) => `${h.operation} ${h.end_ms - h.start_ms}`)
  }
  const generic = await run(`from katta import docs
def handle():
    m = docs("db")
    m.people.insert_one({"_id": "a", "n": 1})
    m.people.find_one({"_id": "a"})
    m.people.update_one({"_id": "a"}, {"$set": {"n": 2}})
    m.people.delete_one({"_id": "a"})
`)
  const azure = await run(`from katta.azure import CosmosClient
def handle():
    c = CosmosClient("u", "k").get_database_client("d").get_container_client("people")
    c.create_item({"id": "a", "n": 1})
    c.read_item("a", "a")
    c.patch_item("a", "a", [{"op": "set", "path": "/n", "value": 2}])
    c.delete_item("a", "a")
`)
  assert.deepStrictEqual(azure, generic)
  const plans = await K.runWorld({ code: `${PRELUDE}
def handle():
    seed()
    q(orders, "SELECT * FROM c WHERE c.total > 1")
    q(orders, "SELECT * FROM c WHERE CONTAINS(c.code, 'c')")
    q(orders, "SELECT * FROM c WHERE c.userId = 'ann'")
    list(orders.query_items("SELECT * FROM c", partition_key="bo"))
    orders.execute_item_batch([("create", ({"id": "n", "userId": "ann"},)), ("delete", ("o0",))], "ann")
`, parts: parts() })
  const detail = plans.trace.hops.slice(4).map((h) => [h.detail.plan, h.detail.partitions, h.detail.items])
  assert.deepStrictEqual(detail, [['IXSCAN /total', 2, undefined], ['COLLSCAN', 2, undefined], ['IXSCAN /userId', 1, undefined], ['PARTITION', 1, undefined], [undefined, undefined, 2]])
})

// ---- the file, the canvas and failures ------------------------------------------------------------------------------

// Why: a setting that does nothing on another cloud's part must not be accepted silently
test('the Cosmos settings are refused on other parts and when wrong, at their line', async () => {
  const code = 'def handle():\n    return 1\n'
  const bad = async (yaml, component = 'azure.cosmos-db') => {
    const { result } = await K.runWorld({ code, parts: [{ ...K.docsPart('db', yaml), component }] })
    assert.strictEqual(result.ok, false, yaml)
    return `${result.violations[0].line} ${result.violations[0].message}`
  }
  assert.match(await bad(DB, 'aws.documentdb'), /^3 .*setting of an Azure Cosmos DB part/)
  assert.match(await bad('collections:\n  a:\n    partition_key: userId\n'), /^3 .*is a path such as/)
  assert.match(await bad('collections:\n  a:\n    default_ttl: 5\n'), /^3 .*needs partition_key/)
  const out = await respond(`
return [status(lambda: database.get_container_client("plain").read_item("a", "a")),
        status(lambda: database.create_container_if_not_exists("orders", PartitionKey(path="/userId"))),
        status(lambda: client.create_database("shop")), status(lambda: orders.read())]
`, { parts: [{ ...K.docsPart('db', `${DB}  plain: {}\n`), component: 'azure.cosmos-db' }] })
  assert.deepStrictEqual(out, [400, 409, 409, 400])
})

// Why: a down or slow database must reach the reader as the SDK's own errors
test('a down or slow part raises the SDK errors', async () => {
  const out = await respond(`
def handle_one():
    try:
        orders.read_item("a", "a")
    except exceptions.CosmosHttpResponseError as e:
        return e.status_code
return handle_one()
`, { calls: [{ actions: [{ part: 'db', action: 'kill' }] }, { module: 'app', function: 'handle' }] }).catch((e) => e)
  assert.strictEqual(out, 503)
})

// ---- wiring ---------------------------------------------------------------------------------------------------------

test('get_container_client needs its arrow, and only an Azure part will do', async () => {
  const runtime = await K.getPythonRuntime()
  const app = `from katta.azure import CosmosClient

container = CosmosClient("u", "k").get_database_client("d").get_container_client("people")


def handle(request):
    return container.read_item("a", "a")
`
  const build = (component, arrows) => buildDesign({
    canvas: { parts: [{ id: 'api', kind: 'server' }, { id: 'db', kind: 'document-database', component }], arrows: arrows.map((to) => ({ from: 'api', to })) },
    files: { 'api.py': app, 'db.yaml': 'collections:\n  people: {}\n' },
    runtime,
    latency: K.loadLatencyTable(),
  })
  const none = await build('azure.cosmos-db', [])
  assert.deepStrictEqual(none.wiringFound.map((w) => w.arrow), [{ from: 'api', to: 'db' }])
  assert.deepStrictEqual((await build('azure.cosmos-db', ['db'])).wiringFound, [])
  const aws = await build('aws.documentdb', ['db'])
  assert.strictEqual(aws.ok, false)
  assert.match(aws.errors[0].message, /an AWS part.*from katta import docs/)
})
