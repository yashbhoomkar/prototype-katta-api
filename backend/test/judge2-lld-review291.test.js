// tests: the nine wrong answers the review of PR 291 found in the store parts and their clients. One test each, run as
// a reader's handler would.
const { test, before } = require('node:test')
const assert = require('node:assert')
const K = require('./judge2LldKit')

before(async () => { await K.getPythonRuntime() })

const CQL = `CREATE TABLE t (k text PRIMARY KEY, m map<text, int>, l list<int>);
CREATE TABLE e (k text, c int, v text, PRIMARY KEY (k, c));`

async function respond(code, parts) {
  const { trace, result } = await K.runWorld({ code, parts })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return trace.response
}

const cql = (body) => respond(`from katta import cql, BatchStatement, SimpleStatement\ns = cql("ks")\ndef handle():\n${body}`, [K.cqlPart('ks', CQL)])

test('UPDATE with two items on one column keeps both', async () => {
  assert.deepStrictEqual(await cql(`    s.execute("INSERT INTO t (k, m, l) VALUES ('a', {'z': 0}, [1, 2, 3])")
    s.execute("UPDATE t SET m['a'] = 1, m['b'] = 2, l[0] = 9, l[2] = 7 WHERE k = 'a'")
    r = s.execute("SELECT m, l FROM t WHERE k = 'a'").one()
    return [dict(r.m), list(r.l)]
`), [{ a: 1, b: 2, z: 0 }, [9, 2, 7]])
})

test('paging ORDER BY DESC over two partitions keeps rows with equal clustering values', async () => {
  assert.deepStrictEqual(await cql(`    for k in ('a', 'b'):
        for c in (1, 2):
            s.execute("INSERT INTO e (k, c) VALUES (%s, %s)", (k, c))
    st = SimpleStatement("SELECT k, c FROM e WHERE k IN ('a', 'b') ORDER BY c DESC", fetch_size=1)
    return [[r.k, r.c] for r in s.execute(st)]
`), [['a', 2], ['b', 2], ['a', 1], ['b', 1]])
})

test('USING TTL ? inside BEGIN BATCH', async () => {
  assert.deepStrictEqual(await cql(`    s.execute("BEGIN BATCH INSERT INTO e (k, c) VALUES (%s, 1) USING TTL %s; APPLY BATCH", ('a', 60))
    return len(list(s.execute("SELECT * FROM e WHERE k = 'a'")))
`), 1)
})

test('BatchStatement.add of a prepared statement with a dict binds by name', async () => {
  assert.deepStrictEqual(await cql(`    b = BatchStatement()
    b.add(s.prepare("INSERT INTO e (k, c, v) VALUES (?, ?, ?)"), {"v": "x", "c": 1, "k": "a"})
    s.execute(b)
    return [list(r) for r in s.execute("SELECT k, c, v FROM e")]
`), [['a', 1, 'x']])
})

test('DELETE of a list element removes it; an index out of range is refused', async () => {
  assert.deepStrictEqual(await cql(`    s.execute("INSERT INTO t (k, l) VALUES ('a', [1, 2, 3])")
    s.execute("DELETE l[0] FROM t WHERE k = 'a'")
    try:
        s.execute("DELETE l[5] FROM t WHERE k = 'a'")
        bad = None
    except Exception as err:
        bad = type(err).__name__
    return [list(s.execute("SELECT l FROM t WHERE k = 'a'").one().l), bad]
`), [[2, 3], 'InvalidRequest'])
})

const docs = (body) => respond(`from katta import docs\ndb = docs("db")\ndef handle():\n${body}`, [K.docsPart('db', 'collections:\n  u:\n    indexes:\n      - keys: {code: 1}\n        unique: true\n')])

test('a commit swaps unique values, and a commit a unique index refuses stores nothing', async () => {
  assert.deepStrictEqual(await docs(`    u = db["u"]
    u.insert_many([{"_id": 1, "code": "a"}, {"_id": 2, "code": "b"}, {"_id": 3, "code": "c"}])
    with db.client.start_session() as s:
        with s.start_transaction():
            u.update_one({"_id": 1}, {"$set": {"code": "t"}}, session=s)
            u.update_one({"_id": 2}, {"$set": {"code": "a"}}, session=s)
            u.update_one({"_id": 1}, {"$set": {"code": "b"}}, session=s)
    swapped = [d["code"] for d in u.find().sort("_id")]
    failed = []
    s = db.client.start_session()
    s.start_transaction()
    u.insert_one({"_id": 4, "code": "d"}, session=s)
    u.insert_one({"_id": 5, "code": "e"}, session=s)
    u.insert_one({"_id": 9, "code": "e2"})
    u.update_one({"_id": 9}, {"$set": {"code": "e"}})
    for _ in range(2):
        try:
            s.commit_transaction()
            failed.append(None)
        except Exception as err:
            failed.append(type(err).__name__)
    return [swapped, failed, sorted(d["_id"] for d in u.find())]
`), [['b', 'a', 'c'], ['DuplicateKeyError', 'OperationFailure'], [1, 2, 3, 9]])
})

const INDEX = 'indexes:\n  a:\n    fields: {n: {type: float}}\n    refresh_interval: 1s\n  b:\n    fields: {n: {type: float}}\n'
const search = (body) => respond(`from katta import search\nes = search("a")\ndef handle():\n${body}`, [K.searchPart('es', INDEX)])

test('mget reads each entry from its own _index', async () => {
  assert.deepStrictEqual(await search(`    es.index(index="a", id="1", body={"n": 1})
    es.index(index="b", id="1", body={"n": 2})
    got = es.mget(body={"docs": [{"_index": "a", "_id": "1"}, {"_index": "b", "_id": "1"}]})
    return [[d["_index"], d["_source"]["n"]] for d in got["docs"]]
`), [['a', 1], ['b', 2]])
})

test('search_after goes on past a document with no value in a float sort field', async () => {
  assert.deepStrictEqual(await search(`    es.index(index="a", id="1", body={"n": 1}, refresh=True)
    es.index(index="a", id="2", body={}, refresh=True)
    q = {"sort": [{"n": "asc"}], "size": 1}
    first = es.search(index="a", body=q)["hits"]["hits"][0]
    second = es.search(index="a", body={**q, "search_after": first["sort"]})["hits"]["hits"][0]
    third = es.search(index="a", body={**q, "search_after": second["sort"]})["hits"]["hits"]
    return [first["_id"], second["_id"], third]
`), ['1', '2', []])
})

// Why a part that refuses once: AutoReconnect is a commit that never arrived, which only a fault can make here
test('a commit that failed is sent again by the retry', async () => {
  const runtime = await K.getPythonRuntime()
  assert.deepStrictEqual(runtime.evalTrusted(`
from katta.clients.docs import ClientSession
sent = []
def run(op, kw):
    sent.append(op)
    if len(sent) == 1:
        raise ConnectionError("lost")
s = ClientSession(iter([1]).__next__)
s.start_transaction()
s._parts["db"] = run
try:
    s.commit_transaction()
except ConnectionError:
    pass
s.commit_transaction()
sent`), ['txn.commit', 'txn.commit'])
})
