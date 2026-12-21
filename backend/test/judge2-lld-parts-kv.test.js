// tests: the key-value part simulator and the reader's `kv` client (plan phase L4b, 24-FORMATS.md section 3): boto3's
// Table operations with their exact replies, DynamoDB's expression subset, conditional writes and races, TTL on the
// simulated clock, botocore's errors, faults, the `<name>.yaml` file checks and determinism.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { runWorld, kvPart, getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')

before(async () => { await getPythonRuntime() })

// Why zero latency for timing tests: TTL boundaries are checked to the millisecond, and a request's own latency
// would move the clock between the write and the read.
const table = loadLatencyTable()
const NO_LATENCY = { ...table, 'key-value-store': { ...table['key-value-store'], read_ms: 0, write_ms: 0 } }

// Why two tables: one with only a partition key (sessions), one with a sort key (events) so query has ranges.
const FILE = `# sessions_store.yaml
tables:
  sessions:
    partition_key: {name: session_id, type: S}
    ttl_attribute: expires_at
  events:
    partition_key: {name: user, type: S}
    sort_key: {name: ts, type: N}
`
const store = (text = FILE) => kvPart('sessions_store', text)
const prelude = `from katta import kv, Key, Attr, ClientError, ConditionalCheckFailedException, ParamValidationError, ReadTimeoutError, ResourceNotFoundException
from decimal import Decimal
s = kv("sessions")
ev = kv("events")
def code(fn):
    try:
        fn()
        return "ok"
    except ClientError as e:
        return e.response["Error"]["Code"] + ": " + e.response["Error"]["Message"]
def seed_events():
    for ts in [10, 20, 30, 40, 50]:
        ev.put_item(Item={"user": "u1", "ts": ts, "kind": "a" if ts < 35 else "b", "tag": "x%d" % ts})
    ev.put_item(Item={"user": "u2", "ts": 5})
`

// Runs `body` (reader code after the prelude) as one request and returns its response, failing on a trace error.
async function respond(body, opts = {}) {
  const { trace, result } = await runWorld({ code: prelude + body, parts: [store()], ...opts })
  assert.ok(result.ok, `world refused: ${JSON.stringify(result.violations)}`)
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return trace.response
}

// Builds a store from `text`, expects the world to refuse it, and returns the first violation.
async function fileRefusal(text) {
  const { result } = await runWorld({ code: 'def handle():\n    return 1\n', parts: [store(text)] })
  assert.strictEqual(result.ok, false, `expected a refusal for:\n${text}`)
  return result.violations[0]
}

// ---- the operations ---------------------------------------------------------------------------------------------

// Why: the reply shapes are the contract the reader codes against (24 section 3.3): numbers come back as Decimal, a
// missing item is a reply WITHOUT "Item", every reply has ResponseMetadata, and ReturnValues picks what comes back.
test('put, get, update, delete: exact boto3 replies, Decimal numbers, ReturnValues of each operation', async () => {
  const r = await respond(`
def handle():
    out = []
    out.append(s.put_item(Item={"session_id": "a", "user": "u", "hits": 1}))
    out.append(type(s.get_item(Key={"session_id": "a"})["Item"]["hits"]).__name__)
    out.append(str(s.get_item(Key={"session_id": "a"})["Item"]))
    out.append(sorted(s.get_item(Key={"session_id": "zz"}).keys()))
    out.append(str(s.put_item(Item={"session_id": "a", "user": "v"}, ReturnValues="ALL_OLD")["Attributes"]))
    out.append(str(s.update_item(Key={"session_id": "a"}, UpdateExpression="SET hits = :h", ExpressionAttributeValues={":h": 7}, ReturnValues="UPDATED_NEW")["Attributes"]))
    out.append(str(s.update_item(Key={"session_id": "a"}, UpdateExpression="SET hits = hits + :n", ExpressionAttributeValues={":n": 1}, ReturnValues="UPDATED_OLD")["Attributes"]))
    out.append(str(s.update_item(Key={"session_id": "a"}, UpdateExpression="SET note = :n", ExpressionAttributeValues={":n": "hi"}, ReturnValues="ALL_NEW")["Attributes"]))
    out.append("Attributes" in s.update_item(Key={"session_id": "a"}, UpdateExpression="REMOVE note"))
    out.append(str(s.update_item(Key={"session_id": "new"}, UpdateExpression="SET hits = :one", ExpressionAttributeValues={":one": 1}, ReturnValues="ALL_NEW")["Attributes"]))
    out.append(str(s.delete_item(Key={"session_id": "a"}, ReturnValues="ALL_OLD")["Attributes"]))
    out.append("Attributes" in s.delete_item(Key={"session_id": "a"}, ReturnValues="ALL_OLD"))
    out.append(str(s.get_item(Key={"session_id": "new"}, ProjectionExpression="hits")["Item"]))
    return out
`)
  assert.deepStrictEqual(r, [
    { ResponseMetadata: { HTTPStatusCode: 200, RetryAttempts: 0 } },
    'Decimal',
    "{'session_id': 'a', 'user': 'u', 'hits': Decimal('1')}",
    ['ResponseMetadata'],
    "{'session_id': 'a', 'user': 'u', 'hits': Decimal('1')}",
    "{'hits': Decimal('7')}",
    "{'hits': Decimal('7')}",
    "{'session_id': 'a', 'user': 'v', 'hits': Decimal('8'), 'note': 'hi'}",
    false,
    "{'session_id': 'new', 'hits': Decimal('1')}",
    "{'session_id': 'a', 'user': 'v', 'hits': Decimal('8')}",
    false,
    "{'hits': Decimal('1')}",
  ])
})

// Why: every value kind boto3 serializes must come back as boto3 deserializes it (sets as sets, maps, lists, bytes,
// bools, None), and the reader's own dict must not be linked to the stored item.
test('values: maps, lists, sets, bytes, bool and None round-trip; the reader cannot change the stored item', async () => {
  const r = await respond(`
def handle():
    item = {"session_id": "a", "m": {"k": [1, "two", None, True]}, "ss": {"x", "y"}, "ns": {1, 2}, "b": b"hi"}
    s.put_item(Item=item)
    item["m"]["k"].append(9)
    got = s.get_item(Key={"session_id": "a"})["Item"]
    got["m"]["k"].append(10)
    again = s.get_item(Key={"session_id": "a"})["Item"]
    return [str(again["m"]), sorted(again["ss"]), sorted(int(n) for n in again["ns"]), again["b"].decode(), type(again["ss"]).__name__]
`)
  assert.deepStrictEqual(r, ["{'k': [Decimal('1'), 'two', None, True]}", ['x', 'y'], [1, 2], 'hi', 'set'])
})

// Why: query is the only way to read many items (scan is refused); each sort-key operator, the order, the page size,
// pagination through LastEvaluatedKey and the filter's Count/ScannedCount difference are what feed code relies on.
test('query: sort-key operators, descending order, Limit with LastEvaluatedKey paging, filter counts, Select COUNT', async () => {
  const r = await respond(`
def ts(resp):
    return [int(i["ts"]) for i in resp["Items"]]
def handle():
    seed_events()
    out = []
    out.append(ts(ev.query(KeyConditionExpression=Key("user").eq("u1"))))
    out.append(ts(ev.query(KeyConditionExpression=Key("user").eq("u1") & Key("ts").gt(20))))
    out.append(ts(ev.query(KeyConditionExpression=Key("user").eq("u1") & Key("ts").lte(20))))
    out.append(ts(ev.query(KeyConditionExpression=Key("user").eq("u1") & Key("ts").between(20, 40))))
    out.append(ts(ev.query(KeyConditionExpression="#u = :u AND ts >= :t", ExpressionAttributeNames={"#u": "user"}, ExpressionAttributeValues={":u": "u1", ":t": 40})))
    out.append(ts(ev.query(KeyConditionExpression=Key("user").eq("u1"), ScanIndexForward=False, Limit=2)))
    page1 = ev.query(KeyConditionExpression=Key("user").eq("u1"), Limit=2)
    page2 = ev.query(KeyConditionExpression=Key("user").eq("u1"), Limit=2, ExclusiveStartKey=page1["LastEvaluatedKey"])
    page3 = ev.query(KeyConditionExpression=Key("user").eq("u1"), Limit=2, ExclusiveStartKey=page2["LastEvaluatedKey"])
    out.append([ts(page1), ts(page2), ts(page3), str(page1["LastEvaluatedKey"]), "LastEvaluatedKey" in page3])
    f = ev.query(KeyConditionExpression=Key("user").eq("u1"), FilterExpression=Attr("kind").eq("b"), Limit=4)
    out.append([ts(f), f["Count"], f["ScannedCount"]])
    c = ev.query(KeyConditionExpression=Key("user").eq("u1"), Select="COUNT")
    out.append([c["Count"], "Items" in c])
    out.append(ev.query(KeyConditionExpression=Key("user").eq("u1") & Key("ts").eq(30), ProjectionExpression="tag")["Items"])
    out.append(ts(ev.query(KeyConditionExpression=Key("user").eq("nobody"))))
    out.append(ts(s.query(KeyConditionExpression=Key("session_id").eq("nothing"))))
    return out
`)
  assert.deepStrictEqual(r, [
    [10, 20, 30, 40, 50], [30, 40, 50], [10, 20], [20, 30, 40], [40, 50], [50, 40],
    [[10, 20], [30, 40], [50], "{'user': 'u1', 'ts': Decimal('20')}", false],
    [[40], 1, 4], [5, false], [{ tag: 'x30' }], [], [],
  ])
})

// Why: begins_with on a string sort key is the "all events of a day" pattern; it must use the key order (bisect), stop
// at the right key, and be refused on a number key as DynamoDB refuses it.
test('query: begins_with on a string sort key, and refused on a number sort key', async () => {
  const text = 'tables:\n  logs:\n    partition_key: {name: app, type: S}\n    sort_key: {name: at, type: S}\n'
  const { trace } = await runWorld({
    code: prelude.replace('s = kv("sessions")\nev = kv("events")\n', '') + `
logs = kv("logs")
ev = kv("events")
def handle():
    for at in ["2026-01-01T10", "2026-01-02T09", "2026-01-02T23", "2026-01-03T00"]:
        logs.put_item(Item={"app": "x", "at": at})
    out = [[i["at"] for i in logs.query(KeyConditionExpression=Key("app").eq("x") & Key("at").begins_with("2026-01-02"))["Items"]]]
    out.append(code(lambda: ev.query(KeyConditionExpression=Key("user").eq("u") & Key("ts").begins_with(1))))
    return out
`,
    parts: [kvPart('logs_store', text), store()],
  })
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  assert.deepStrictEqual(trace.response[0], ['2026-01-02T09', '2026-01-02T23'])
  assert.match(trace.response[1], /^ValidationException: .*begins_with.*N/)
})

// ---- expressions ------------------------------------------------------------------------------------------------

// Why: update expressions carry counters, lists and sets; each clause, if_not_exists, list_append, ADD on a set,
// nested paths and the "read before write" rule (a swap) must behave as DynamoDB's.
test('update expressions: arithmetic, if_not_exists, list_append, REMOVE, ADD numbers and sets, nested paths, swap', async () => {
  const r = await respond(`
def upd(expr, values=None, names=None):
    kw = {"Key": {"session_id": "a"}, "UpdateExpression": expr, "ReturnValues": "ALL_NEW"}
    if values: kw["ExpressionAttributeValues"] = values
    if names: kw["ExpressionAttributeNames"] = names
    return s.update_item(**kw)["Attributes"]
def handle():
    s.put_item(Item={"session_id": "a", "n": 5, "l": [1], "m": {"inner": {"x": 1}}, "p": "P", "q": "Q"})
    out = []
    out.append(int(upd("SET n = n - :d", {":d": 2})["n"]))
    out.append(int(upd("SET c = if_not_exists(c, :z) + :one", {":z": 0, ":one": 1})["c"]))
    out.append(int(upd("SET c = if_not_exists(c, :z) + :one", {":z": 0, ":one": 1})["c"]))
    out.append([int(x) for x in upd("SET l = list_append(l, :more)", {":more": [2, 3]})["l"]])
    out.append(int(upd("SET m.inner.x = :v, #k = :v", {":v": 9}, {"#k": "kw"})["m"]["inner"]["x"]))
    out.append(int(upd("ADD visits :one", {":one": 1})["visits"]))
    out.append(sorted(upd("ADD tags :t", {":t": {"a", "b"}})["tags"]))
    out.append(sorted(upd("DELETE tags :t", {":t": {"a"}})["tags"]))
    out.append(sorted(k for k in upd("REMOVE l, m.inner")))
    item = upd("SET p = q, q = p")
    out.append([item["p"], item["q"]])
    return out
`)
  assert.deepStrictEqual(r, [3, 1, 2, [1, 2, 3], 9, 1, ['a', 'b'], ['b'], ['c', 'kw', 'm', 'n', 'p', 'q', 'session_id', 'tags', 'visits'], ['Q', 'P']])
})

// Why: an update that cannot apply must fail with DynamoDB's own message and leave the item unchanged.
test('update errors: missing attribute in arithmetic, wrong type, key attribute, overlapping paths leave the item as it was', async () => {
  const r = await respond(`
def handle():
    s.put_item(Item={"session_id": "a", "name": "x"})
    k = {"session_id": "a"}
    out = [
        code(lambda: s.update_item(Key=k, UpdateExpression="SET hits = hits + :n", ExpressionAttributeValues={":n": 1})),
        code(lambda: s.update_item(Key=k, UpdateExpression="SET name = name + :n", ExpressionAttributeValues={":n": 1})),
        code(lambda: s.update_item(Key=k, UpdateExpression="SET session_id = :n", ExpressionAttributeValues={":n": "b"})),
        code(lambda: s.update_item(Key=k, UpdateExpression="SET a = :n, a = :n", ExpressionAttributeValues={":n": 1})),
        code(lambda: s.update_item(Key=k, UpdateExpression="SET a = :n")),
        code(lambda: s.update_item(Key=k, UpdateExpression="SET a = :n", ExpressionAttributeValues={":n": 1, ":unused": 2})),
        code(lambda: s.update_item(Key=k, UpdateExpression="SETT a = :n", ExpressionAttributeValues={":n": 1})),
    ]
    out.append(str(s.get_item(Key=k)["Item"]))
    return out
`)
  assert.match(r[0], /^ValidationException: The provided expression refers to an attribute that does not exist in the item$/)
  assert.match(r[1], /^ValidationException: An operand in the update expression has an incorrect data type$/)
  assert.match(r[2], /^ValidationException: .*Cannot update attribute session_id. This attribute is part of the key$/)
  assert.match(r[3], /^ValidationException: .*Two document paths overlap/)
  assert.match(r[4], /^ValidationException: An expression attribute value used in expression is not defined; attribute value: :n$/)
  assert.match(r[5], /^ValidationException: Value provided in ExpressionAttributeValues unused in expressions: keys: \{:unused\}$/)
  assert.match(r[6], /^ValidationException: Invalid UpdateExpression: Syntax error; token: "SETT"/)
  assert.strictEqual(r[7], "{'session_id': 'a', 'name': 'x'}")
})

// Why: conditions decide every conditional write; each function and operator, written and built (Attr), with #name
// placeholders, and DynamoDB's type rules (a number never equals a string) must hold.
test('conditions: exists, comparisons, AND/OR/NOT, begins_with, contains, IN, BETWEEN, Attr builders, #names', async () => {
  const r = await respond(`
def put(cond, values=None, names=None):
    kw = {"Item": {"session_id": "a", "n": 5, "name": "alice", "tags": {"x"}, "l": ["p"]}, "ConditionExpression": cond}
    if values: kw["ExpressionAttributeValues"] = values
    if names: kw["ExpressionAttributeNames"] = names
    return code(lambda: s.put_item(**kw))[:2]
def handle():
    s.put_item(Item={"session_id": "a", "n": 5, "name": "alice", "tags": {"x"}, "l": ["p"]})
    return [
        put("attribute_exists(session_id)"), put("attribute_not_exists(session_id)"),
        put("n = :v", {":v": 5}), put("n = :v", {":v": "5"}), put("n <> :v", {":v": 6}), put("n > :v AND n < :w", {":v": 1, ":w": 3}),
        put("n > :v OR n < :w", {":v": 1, ":w": 3}), put("NOT n = :v", {":v": 5}), put("(n = :v)", {":v": 5}),
        put("begins_with(#nm, :p)", {":p": "al"}, {"#nm": "name"}), put("contains(tags, :t)", {":t": "x"}), put("contains(l, :t)", {":t": "p"}),
        put("n IN (:a, :b)", {":a": 4, ":b": 5}), put("n BETWEEN :a AND :b", {":a": 6, ":b": 9}), put("size(#nm) = :five", {":five": 5}, {"#nm": "name"}),
        put(Attr("n").gte(5) & Attr("missing").not_exists()), put(Attr("n").ne(5) | ~Attr("name").exists()), put(Attr("n").is_in([1, 2])),
        put("missing < :v", {":v": 1}), put("missing <> :v", {":v": 1}),
    ]
`)
  assert.deepStrictEqual(r, ['ok', 'Co', 'ok', 'Co', 'ok', 'Co', 'ok', 'Co', 'ok', 'ok', 'ok', 'ok', 'ok', 'Co', 'ok', 'ok', 'Co', 'Co', 'Co', 'ok'])
})

// ---- conditional writes and races -------------------------------------------------------------------------------

// Why: the race tests of later phases depend on create-if-absent: of two writers claiming one key, exactly one wins
// and the other gets ConditionalCheckFailedException (catchable three ways), seeing the winner's item when it asks.
test('race: two writers claim one key with attribute_not_exists, exactly one wins; the loser can read the winner', async () => {
  const code = prelude + `
def claim(who):
    try:
        s.put_item(Item={"session_id": "alias", "owner": who}, ConditionExpression="attribute_not_exists(session_id)",
                   ReturnValuesOnConditionCheckFailure="ALL_OLD")
        return [who, "won"]
    except s.meta.client.exceptions.ConditionalCheckFailedException as e:
        return [who, "lost", e.response["Error"]["Code"], e.response["Item"]["owner"], isinstance(e, ClientError),
                isinstance(e, ConditionalCheckFailedException), str(e)]
`
  const { traces } = await runWorld({ code, parts: [store()], calls: [{ module: 'app', function: 'claim', args: ['w1'] }, { module: 'app', function: 'claim', args: ['w2'] }] })
  assert.deepStrictEqual(traces[0].response, ['w1', 'won'])
  assert.deepStrictEqual(traces[1].response, ['w2', 'lost', 'ConditionalCheckFailedException', 'w1', true, true,
    'An error occurred (ConditionalCheckFailedException) when calling the PutItem operation: The conditional request failed'])
  assert.strictEqual(traces[1].hops[1].outcome, 'ConditionalCheckFailedException')
})

// Why: a capped counter (seats left, rate limit) is an update with a condition; past the cap every writer fails and
// the stored value never passes the cap.
test('race: a capped counter with a conditional update never passes the cap', async () => {
  const r = await respond(`
def handle():
    s.put_item(Item={"session_id": "seats", "taken": 0})
    results = []
    for i in range(5):
        results.append(code(lambda: s.update_item(Key={"session_id": "seats"}, UpdateExpression="SET taken = taken + :one",
                                                  ConditionExpression="taken < :cap", ExpressionAttributeValues={":one": 1, ":cap": 3}))[:2])
    return [results, int(s.get_item(Key={"session_id": "seats"})["Item"]["taken"])]
`)
  assert.deepStrictEqual(r, [['ok', 'ok', 'ok', 'Co', 'Co'], 3])
})

// ---- time to live -----------------------------------------------------------------------------------------------

// Why: Decision 5: an item is gone for every read at its expiry second on the seeded clock (DynamoDB deletes late; the
// panel explains it). One millisecond before, get, query and a condition still see it; at the expiry nothing does.
test('TTL: alive 1 ms before expiry, gone for get, condition and stats at the expiry, a non-number TTL is ignored', async () => {
  const code = prelude + `
import time
def write():
    s.put_item(Item={"session_id": "a", "expires_at": int(time.time()) + 10})
    s.put_item(Item={"session_id": "b", "expires_at": "soon"})
def look():
    return ["Item" in s.get_item(Key={"session_id": "a"}), "Item" in s.get_item(Key={"session_id": "b"}),
            code(lambda: s.put_item(Item={"session_id": "a"}, ConditionExpression="attribute_not_exists(session_id)"))[:2]]
`
  const { traces, result } = await runWorld({
    code, parts: [store()], latency: NO_LATENCY,
    calls: [{ module: 'app', function: 'write' }, { module: 'app', function: 'look', advance_ms: 9999 },
      { module: 'app', function: 'look', advance_ms: 1 }],
  })
  assert.deepStrictEqual(traces[1].response, [true, true, 'Co'])
  assert.deepStrictEqual(traces[2].response, [false, true, 'ok'])
  assert.strictEqual(result.part_stats.sessions_store.expired_items, 1)
})

// ---- errors -----------------------------------------------------------------------------------------------------

// Why: boto3 checks parameters and converts values before sending; these mistakes must fail in the reader's line with
// botocore's or boto3's own class and message, and nothing may reach the table.
test('client errors: unknown and missing parameters, positional arguments, float values, a bad Limit', async () => {
  const r = await respond(`
def kind(fn):
    try:
        fn()
        return "ok"
    except (ParamValidationError, TypeError) as e:
        return type(e).__name__ + ": " + str(e)
def handle():
    return [
        kind(lambda: s.put_item(Itme={"session_id": "a"})),
        kind(lambda: s.get_item()),
        kind(lambda: s.get_item({"session_id": "a"})),
        kind(lambda: s.put_item(Item={"session_id": "a", "price": 1.5})),
        kind(lambda: ev.query(KeyConditionExpression=Key("user").eq("u"), Limit=0)),
        kind(lambda: s.put_item(Item={"session_id": "a", "price": Decimal("1.5")})),
        code(lambda: s.put_item(Item={"session_id": "a"}, Expected={})),
    ]
`)
  assert.match(r[0], /^ParamValidationError: Parameter validation failed:\nUnknown parameter in input: "Itme", must be one of: .*Item/)
  assert.match(r[0], /Missing required parameter in input: "Item"/)
  assert.match(r[1], /^ParamValidationError: .*Missing required parameter in input: "Key"/s)
  assert.strictEqual(r[2], 'TypeError: get_item() only accepts keyword arguments.')
  assert.strictEqual(r[3], 'TypeError: Float types are not supported. Use Decimal types instead.')
  assert.match(r[4], /Invalid value for parameter Limit, value: 0, valid min value: 1/)
  assert.strictEqual(r[5], 'ok')
  assert.match(r[6], /^ValidationException: Expected is not available/)
})

// Why: the service's own refusals (key schema, types, empty keys, item size, unknown table, refused operations) are
// ClientErrors with DynamoDB's codes, raised from the table, not from the client.
test('service errors: key schema, key type, empty key, 400 KB item, unknown table, scan and indexes refused', async () => {
  const r = await respond(`
def handle():
    return [
        code(lambda: s.get_item(Key={"session_id": "a", "extra": 1})),
        code(lambda: s.put_item(Item={"session_id": 5})),
        code(lambda: s.put_item(Item={"user": "x"})),
        code(lambda: s.put_item(Item={"session_id": ""})),
        code(lambda: s.put_item(Item={"session_id": "big", "blob": "x" * (400 * 1024)})),
        code(lambda: kv("no_such_table").get_item(Key={"id": "a"})),
        code(lambda: s.scan()),
        code(lambda: ev.query(KeyConditionExpression=Key("user").eq("u"), IndexName="by_kind")),
        code(lambda: ev.query(KeyConditionExpression=Key("ts").eq(1))),
        code(lambda: ev.query(KeyConditionExpression=Key("user").eq(1))),
        isinstance(ResourceNotFoundException({"Error": {}}, "X"), ClientError),
    ]
`)
  assert.strictEqual(r[0], 'ValidationException: The provided key element does not match the schema')
  assert.strictEqual(r[1], 'ValidationException: One or more parameter values were invalid: Type mismatch for key session_id expected: S actual: N')
  assert.strictEqual(r[2], 'ValidationException: One or more parameter values were invalid: Missing the key session_id in the item')
  assert.match(r[3], /cannot contain an empty string value. Key: session_id/)
  assert.strictEqual(r[4], 'ValidationException: Item size has exceeded the maximum allowed size')
  assert.strictEqual(r[5], 'ResourceNotFoundException: Requested resource not found: Table: no_such_table not found')
  assert.match(r[6], /^ValidationException: Scan is not available/)
  assert.match(r[7], /^ValidationException: The table does not have the specified index: by_kind/)
  assert.strictEqual(r[8], 'ValidationException: Query condition missed key schema element: user')
  assert.match(r[9], /Condition parameter type does not match schema type/)
  assert.strictEqual(r[10], true)
})

// ---- faults -----------------------------------------------------------------------------------------------------

// Why: review findings: DynamoDB refuses an empty set anywhere in an item (boto3 sends it, the service answers
// ValidationException; an update that would store one is refused too), and BETWEEN with reversed bounds in a key
// condition is a ValidationException, not an empty result. Nothing is written by a refused put.
test('service errors: an empty set in an item, BETWEEN with low above high in a key condition', async () => {
  const r = await respond(`
def handle():
    seed_events()
    return [code(lambda: s.put_item(Item={"session_id": "e", "tags": set()})),
            code(lambda: s.put_item(Item={"session_id": "e", "m": {"inner": [set()]}})),
            "Item" in s.get_item(Key={"session_id": "e"}),
            code(lambda: s.update_item(Key={"session_id": "e"}, UpdateExpression="SET tags = :t", ExpressionAttributeValues={":t": set()})),
            code(lambda: ev.query(KeyConditionExpression=Key("user").eq("u1") & Key("ts").between(40, 20))),
            code(lambda: ev.query(KeyConditionExpression="#u = :u AND ts BETWEEN :a AND :b", ExpressionAttributeNames={"#u": "user"},
                                  ExpressionAttributeValues={":u": "u1", ":a": 40, ":b": 20})),
            ev.query(KeyConditionExpression=Key("user").eq("u1") & Key("ts").between(20, 20))["Count"]]
`)
  const empty = 'ValidationException: One or more parameter values were invalid: An number set  may not be empty'
  // Why the prefix on the update: its empty set is in ExpressionAttributeValues, which AWS words with the key.
  assert.deepStrictEqual(r.slice(0, 4), [empty, empty, false,
    'ValidationException: ExpressionAttributeValues contains invalid value: One or more parameter values were invalid: ' +
    'An number set  may not be empty for key :t'])
  for (const m of r.slice(4, 6)) {
    assert.match(m, /^ValidationException: Invalid KeyConditionExpression: The BETWEEN operator requires upper bound to be greater than or equal to lower bound; lower bound operand: AttributeValue: \{N:40\}, upper bound operand: AttributeValue: \{N:20\}$/)
  }
  assert.strictEqual(r[6], 1)
})

// Why: review findings: an empty set in ExpressionAttributeValues is refused when the request is read, before the
// condition runs (DynamoDB answers ValidationException, never ConditionalCheckFailed), for ADD and DELETE of an empty
// set and for a value only a condition uses; nothing is written. A binary BETWEEN error spells its bounds in base64
// like AWS (YWJj), not as Python bytes reprs.
test('service errors: empty sets in ExpressionAttributeValues beat the condition; binary BETWEEN bounds in base64', async () => {
  const BIN = 'tables:\n  blobs:\n    partition_key: {name: k, type: S}\n    sort_key: {name: b, type: B}\n'
  const { trace, result } = await runWorld({
    code: prelude + `
blobs = kv("blobs")
def handle():
    s.put_item(Item={"session_id": "a", "tags": {"x"}})
    miss = "attribute_exists(nope)"
    return [code(lambda: s.update_item(Key={"session_id": "a"}, UpdateExpression="ADD tags :e", ConditionExpression=miss,
                                       ExpressionAttributeValues={":e": set()})),
            code(lambda: s.update_item(Key={"session_id": "a"}, UpdateExpression="DELETE tags :e", ConditionExpression=miss,
                                       ExpressionAttributeValues={":e": set()})),
            code(lambda: s.put_item(Item={"session_id": "b"}, ConditionExpression="tags = :e", ExpressionAttributeValues={":e": set()})),
            code(lambda: s.delete_item(Key={"session_id": "a"}, ConditionExpression="tags = :e", ExpressionAttributeValues={":e": set()})),
            code(lambda: s.update_item(Key={"session_id": "a"}, UpdateExpression="SET n = :n", ConditionExpression=miss,
                                       ExpressionAttributeValues={":n": 1})).split(":")[0],
            sorted(s.get_item(Key={"session_id": "a"})["Item"]["tags"]), "Item" in s.get_item(Key={"session_id": "b"}),
            code(lambda: blobs.query(KeyConditionExpression=Key("k").eq("x") & Key("b").between(b"abd", b"abc")))]
`, parts: [kvPart('sessions_store', FILE.replace('tables:\n', BIN))],
  })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  const r = trace.response
  // Why AWS's ExpressionAttributeValues wording with the key: the empty set is a placeholder value, not an item attribute.
  const empty = 'ValidationException: ExpressionAttributeValues contains invalid value: One or more parameter values ' +
    'were invalid: An number set  may not be empty for key :e'
  assert.deepStrictEqual(r.slice(0, 4), [empty, empty, empty, empty])
  assert.strictEqual(r[4], 'ConditionalCheckFailedException')
  assert.deepStrictEqual(r.slice(5, 7), [['x'], false])
  assert.strictEqual(r[7], 'ValidationException: Invalid KeyConditionExpression: The BETWEEN operator requires upper bound to be ' +
    'greater than or equal to lower bound; lower bound operand: AttributeValue: {B:YWJk}, upper bound operand: AttributeValue: {B:YWJj}')
})

// Why: third-round review findings: an empty frozenset is the same empty set as set() (serialize accepts both), so
// the part's check must refuse it too, in an item and in ExpressionAttributeValues; and a value nested in a placeholder
// (a map holding an empty set) is named by its placeholder key, as AWS does. Checked on the part's own functions
// because the client turns a frozenset into a set before the part sees it.
test('empty sets: frozenset is refused like set; ExpressionAttributeValues names the placeholder key', async () => {
  const rt = await getPythonRuntime()
  const out = rt.evalTrusted(`
from katta.parts.kv_values import check_no_empty_sets
from katta.parts.kv_expr import Binding
from katta.errors import ClientError
def msg(fn):
    try:
        fn()
        return "ok"
    except ClientError as e:
        return e.response["Error"]["Message"]
[msg(lambda: check_no_empty_sets({"t": frozenset()}, "PutItem")),
 msg(lambda: check_no_empty_sets({"t": frozenset({1})}, "PutItem")),
 msg(lambda: Binding(None, {":e": frozenset()}, "UpdateItem")),
 msg(lambda: Binding(None, {":ok": 1, ":m": {"in": [set()]}}, "UpdateItem"))]
`)
  const base = 'One or more parameter values were invalid: An number set  may not be empty'
  assert.deepStrictEqual(out, [base, 'ok', `ExpressionAttributeValues contains invalid value: ${base} for key :e`,
    `ExpressionAttributeValues contains invalid value: ${base} for key :m`])
})

// Why: a killed table answers 503 ServiceUnavailable at once (DynamoDB is a managed endpoint), data survives a restart;
// a slow one past botocore's 60 s read timeout raises ReadTimeoutError and the write does not happen.
test('faults: kill gives ServiceUnavailable 503, restart keeps data; slow past 60 s gives ReadTimeoutError, not applied', async () => {
  const code = prelude + `
def put(v):
    try:
        s.put_item(Item={"session_id": "a", "v": v})
        return "ok"
    except ClientError as e:
        return [e.response["Error"]["Code"], e.response["ResponseMetadata"]["HTTPStatusCode"]]
    except ReadTimeoutError as e:
        return ["timeout", str(e)]
def read():
    return s.get_item(Key={"session_id": "a"})["Item"]["v"]
`
  const { traces } = await runWorld({
    code, parts: [store()],
    calls: [{ module: 'app', function: 'put', args: ['one'] },
      { module: 'app', function: 'put', args: ['two'], actions: [{ part: 'sessions_store', action: 'kill' }] },
      { module: 'app', function: 'read', actions: [{ part: 'sessions_store', action: 'restart' }] },
      { module: 'app', function: 'put', args: ['three'], actions: [{ part: 'sessions_store', action: 'slow', args: { extra_ms: 60000 } }] },
      { module: 'app', function: 'read', actions: [{ part: 'sessions_store', action: 'slow', args: { extra_ms: 0 } }] }],
  })
  assert.deepStrictEqual(traces[1].response, ['ServiceUnavailable', 503])
  assert.strictEqual(traces[1].hops[1].end_ms - traces[1].hops[1].start_ms, 1)
  assert.strictEqual(traces[2].response, 'one')
  assert.deepStrictEqual(traces[3].response, ['timeout', 'Read timeout on endpoint URL: "http://sessions_store:8000/"'])
  assert.strictEqual(traces[3].hops[1].end_ms - traces[3].hops[1].start_ms, 60000)
  assert.strictEqual(traces[4].response, 'one')
})

// Why: flush is the "store emptied" fault and snapshot how a test sees contents: plain JSON (numbers as int or float,
// sets sorted, bytes in hex), tables kept, items gone.
test('Stateful: snapshot lists every table in key order as plain JSON; flush empties them and keeps the schema', async () => {
  const code = prelude + `
def fill():
    seed_events()
    s.put_item(Item={"session_id": "b", "price": Decimal("2.5"), "tags": {"y", "x"}, "raw": b"\\x01"})
def after():
    s.put_item(Item={"session_id": "c"})
    return len(ev.query(KeyConditionExpression=Key("user").eq("u1"))["Items"])
`
  const { result, traces } = await runWorld({
    code, parts: [store()],
    calls: [{ module: 'app', function: 'fill' },
      { actions: [{ part: 'sessions_store', action: 'snapshot' }, { part: 'sessions_store', action: 'flush' }, { part: 'sessions_store', action: 'snapshot' }] },
      { module: 'app', function: 'after' }],
  })
  const [before, , emptied] = result.action_results.map((a) => a.result)
  assert.deepStrictEqual(before.tables.sessions, [{ session_id: 'b', price: 2.5, tags: ['x', 'y'], raw: { $bytes: '01' } }])
  assert.deepStrictEqual(before.tables.events.map((i) => [i.user, i.ts]), [['u1', 10], ['u1', 20], ['u1', 30], ['u1', 40], ['u1', 50], ['u2', 5]])
  assert.deepStrictEqual(emptied, { tables: { sessions: [], events: [] } })
  assert.strictEqual(traces[1].response, 0)
  assert.deepStrictEqual(result.part_stats.sessions_store.items, { sessions: 1, events: 0 })
})

// ---- the file ---------------------------------------------------------------------------------------------------

// Why: a broken `<name>.yaml` must stop the world with the line of the mistake (21 section 4.1), each rule its message.
const BAD_FILES = [
  ['no partition key', 'tables:\n  t1x:\n    sort_key: {name: a, type: S}\n', 2, /needs a partition_key/],
  ['a bad key type', 'tables:\n  t1x:\n    partition_key: {name: a, type: X}\n', 3, /partition_key must be \{name/],
  ['an unknown field', 'tables:\n  t1x:\n    partition_key: {name: a, type: S}\n    ttl: x\n', 4, /unknown field 'ttl'/],
  ['a bad table name', 'tables:\n  "a b":\n    partition_key: {name: a, type: S}\n', 2, /table name 'a b'/],
  ['a sort key equal to the partition key', 'tables:\n  t1x:\n    partition_key: {name: a, type: S}\n    sort_key: {name: a, type: N}\n', 4, /must differ/],
  ['an unknown top-level setting', 'tables: {}\nreplicas: 3\n', 2, /unknown setting 'replicas'/],
  ['a bad index', 'tables:\n  t1x:\n    partition_key: {name: a, type: S}\n    indexes:\n      - {name: i}\n', 5, /each index/],
]
for (const [label, text, line, message] of BAD_FILES) {
  test(`file: ${label} is refused with its line`, async () => {
    const v = await fileRefusal(text)
    assert.strictEqual(v.file, 'sessions_store.yaml')
    assert.strictEqual(v.line, line)
    assert.match(v.message, message)
  })
}

// Why: the file starts as comments only (21 section 4.1); an empty store is valid and any table is then unknown.
test('file: an empty file (comments only) is a store without tables', async () => {
  const { trace, result } = await runWorld({ code: prelude.split('s = kv')[0] + 'def handle():\n    try:\n        kv("x").get_item(Key={"a": "b"})\n    except ResourceNotFoundException:\n        return "no table"\n', parts: [store('# sessions_store.yaml\n# tables:\n')] })
  assert.ok(result.ok)
  assert.strictEqual(trace.response, 'no table')
})

// ---- latency, determinism, sandbox --------------------------------------------------------------------------------

// Why: the hop costs come from capacity.yaml (read 4 ms, write 6 ms), never from numbers in Python.
test('latency: reads and writes cost the capacity.yaml numbers', async () => {
  assert.deepStrictEqual([table['key-value-store'].read_ms, table['key-value-store'].write_ms], [4, 6])
  const { trace } = await runWorld({ code: prelude + 'def handle():\n    s.put_item(Item={"session_id": "a"})\n    s.get_item(Key={"session_id": "a"})\n', parts: [store()] })
  const hops = trace.hops.filter((h) => h.part === 'sessions_store')
  assert.deepStrictEqual(hops.map((h) => [h.operation, h.end_ms - h.start_ms]), [['PutItem', 6], ['GetItem', 4]])
})

// Why: same seed, same trace; nothing in the store may depend on hashing or the machine.
test('determinism: the same seed gives identical traces for a workload with queries, conditions and TTL', async () => {
  const code = prelude + `
import time
def handle():
    seed_events()
    for i in range(20):
        code(lambda: s.put_item(Item={"session_id": "k%d" % (i % 7), "expires_at": int(time.time()) + i % 3, "tags": {"a", "b", "c%d" % i}},
                                ConditionExpression="attribute_not_exists(session_id)"))
    return [sorted(s.get_item(Key={"session_id": "k1"}).get("Item", {}).get("tags", [])), ev.query(KeyConditionExpression=Key("user").eq("u1"))["Count"]]
`
  const run = () => runWorld({ code, parts: [store()], seed: 7, calls: [{ module: 'app', function: 'handle' }, { module: 'app', function: 'handle', advance_ms: 2500 }] })
  const [a, b] = [await run(), await run()]
  assert.strictEqual(JSON.stringify(a.result), JSON.stringify(b.result))
  assert.ok(a.result.part_stats.sessions_store.conditional_check_failed > 0)
})

// Why: the Table object must give no path to the part or the world.
test('sandbox: the table offers no path to the part or the world', async () => {
  const { result } = await runWorld({ code: prelude + 'def handle():\n    return s._send.__closure__\n', parts: [store()] })
  assert.strictEqual(result.ok, false)
  assert.ok(result.violations.some((v) => v.rule === 'attribute' && /__closure__/.test(v.message)))
})
