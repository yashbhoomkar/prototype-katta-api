// tests: S33 F1, a read right after a write may be old (fault `lag`, parts/lag.py, test L-G17): which reads are old and
// which never are, what stays in the present, and that a problem which promises nothing gets a note, not a failure.
const { test, before } = require('node:test')
const assert = require('node:assert')
const K = require('./judge2LldKit')
const { genericTests } = require('../judge2/lld/tests/generic')
const { runTest } = require('../judge2/lld/tests/run')
const { testResult } = require('../judge2/lld/tests/result')
const { redactResult } = require('../judge2/lld/submit/redact')
const { pythonSteps } = require('../judge2/lld/tests/steps')

before(async () => { await K.getPythonRuntime() })

const TABLES = `tables:
  links:
    partition_key: {name: id, type: S}
    ttl_attribute: expires
    stream: NEW_AND_OLD_IMAGES
    indexes:
      - {name: by_owner, partition_key: {name: owner, type: S}}
`
const store = () => K.kvPart('store', TABLES)
const LAG = { actions: [{ part: 'store', action: 'lag' }] }

// The reader code `body` as handle() of one request, after `before` calls; fails on any world or request error
async function ask(body, { calls = [LAG], parts = [store()], prelude, extraFiles = {} } = {}) {
  const code = `${prelude ?? 'from katta import kv, Key\nfrom katta.aws import boto3\nt = kv("links")\nc = boto3.client("dynamodb")\n'}\ndef handle():\n${body.trim().split('\n').map((l) => `    ${l}`).join('\n')}\n`
  const { result } = await K.runWorld({ code, parts, extraFiles, calls: [...calls, { module: 'app', function: 'handle' }] })
  assert.ok(result.ok, JSON.stringify(result.violations))
  const trace = result.traces.at(-1)
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return trace
}

test('a plain read is old; ConsistentRead is new; a transaction reads new; the hop says when it was old', async () => {
  const trace = await ask(`
t.put_item(Item={"id": "a", "n": 1})
key = {"id": {"S": "a"}}
return [t.get_item(Key={"id": "a"}).get("Item"), int(t.get_item(Key={"id": "a"}, ConsistentRead=True)["Item"]["n"]),
        "Item" in c.transact_get_items(TransactItems=[{"Get": {"TableName": "links", "Key": key}}])["Responses"][0]]
`)
  assert.deepStrictEqual(trace.response, [null, 1, true])
  assert.deepStrictEqual(trace.hops.filter((h) => h.detail && h.detail.old).length, 1)
})

test('scan, query, batch and PartiQL are old unless they ask for the newest, table by table', async () => {
  const trace = await ask(`
t.put_item(Item={"id": "a", "owner": "u"})
keys = [{"id": {"S": "a"}}]
def batch(strong):
    return len(c.batch_get_item(RequestItems={"links": {"Keys": keys, "ConsistentRead": strong}, "plain": {"Keys": keys}})["Responses"]["links"])
select = 'SELECT * FROM "links" WHERE "id" = ?'
args = [{"S": "a"}]
return [t.query(KeyConditionExpression=Key("id").eq("a"))["Count"],
        t.query(KeyConditionExpression=Key("id").eq("a"), ConsistentRead=True)["Count"],
        c.scan(TableName="links")["Count"], c.scan(TableName="links", ConsistentRead=True)["Count"],
        batch(False), batch(True),
        len(c.execute_statement(Statement=select, Parameters=args)["Items"]),
        len(c.execute_statement(Statement=select, Parameters=args, ConsistentRead=True)["Items"]),
        sum("Item" in r for r in c.batch_execute_statement(Statements=[{"Statement": select, "Parameters": args}])["Responses"]),
        sum("Item" in r for r in c.batch_execute_statement(Statements=[{"Statement": select, "Parameters": args, "ConsistentRead": True}])["Responses"])]
`, { parts: [K.kvPart('store', `${TABLES}  plain:\n    partition_key: {name: id, type: S}\n`)] })
  assert.deepStrictEqual(trace.response, [0, 1, 0, 1, 0, 1, 0, 1, 0, 1])
})

test('an index is old even right after a strong read, and the present index is untouched by it', async () => {
  const table = 'from katta import Key\nfrom katta.aws import boto3\nt = boto3.resource("dynamodb").Table("links")\n'
  const trace = await ask(`
def mine():
    return t.query(IndexName="by_owner", KeyConditionExpression=Key("owner").eq("u"))["Count"]
t.put_item(Item={"id": "a", "owner": "u"})
first = mine()
t.get_item(Key={"id": "a"}, ConsistentRead=True)
t.put_item(Item={"id": "b", "owner": "u"})
return [first, mine()]
`, { prelude: table })
  assert.deepStrictEqual(trace.response, [0, 0])
  // after the lag the index, kept by every write, holds both
  const later = await ask(`return t.query(IndexName="by_owner", KeyConditionExpression=Key("owner").eq("u"))["Count"]`, {
    calls: [LAG, { module: 'app', function: 'seed' }, { module: 'app', function: 'look' }, { advance_ms: 1001 }],
    prelude: 'from katta import Key\nfrom katta.aws import boto3\nt = boto3.resource("dynamodb").Table("links")\ndef seed():\n    t.put_item(Item={"id": "a", "owner": "u"})\n    t.put_item(Item={"id": "b", "owner": "u"})\ndef look():\n    t.query(IndexName="by_owner", KeyConditionExpression=Key("owner").eq("u"))\n',
  })
  assert.strictEqual(later.response, 2)
})

test('a condition and an update see the present, streams and tokens are not disturbed by an old read', async () => {
  const trace = await ask(`
t.put_item(Item={"id": "a", "n": 1})
t.get_item(Key={"id": "a"})
try:
    t.put_item(Item={"id": "a", "n": 2}, ConditionExpression="attribute_not_exists(id)")
    taken = False
except Exception as e:
    taken = "ConditionalCheckFailed" in str(e)
after = int(t.update_item(Key={"id": "a"}, UpdateExpression="ADD n :one", ExpressionAttributeValues={":one": 1}, ReturnValues="ALL_NEW")["Attributes"]["n"])
put = [{"Put": {"TableName": "links", "Item": {"id": {"S": "z"}}}}]
c.transact_write_items(TransactItems=put, ClientRequestToken="tok")
t.get_item(Key={"id": "z"})
c.transact_write_items(TransactItems=put, ClientRequestToken="tok")
streams = boto3.client("dynamodbstreams")
arn = streams.list_streams(TableName="links")["Streams"][0]["StreamArn"]
it = streams.get_shard_iterator(StreamArn=arn, ShardId=streams.describe_stream(StreamArn=arn)["StreamDescription"]["Shards"][0]["ShardId"], ShardIteratorType="TRIM_HORIZON")["ShardIterator"]
return [taken, after, len(streams.get_records(ShardIterator=it)["Records"])]
`)
  assert.deepStrictEqual(trace.response, [true, 2, 3])
})

test('the lag passes with the clock, and with the fault off nothing is kept', async () => {
  const prelude = 'from katta import kv\nt = kv("links")\ndef seed():\n    t.put_item(Item={"id": "a"})\n'
  const body = 'return "Item" in t.get_item(Key={"id": "a"})'
  const seed = { module: 'app', function: 'seed' }
  assert.strictEqual((await ask(body, { prelude, calls: [LAG, seed] })).response, false)
  assert.strictEqual((await ask(body, { prelude, calls: [LAG, seed, { advance_ms: 1001 }] })).response, true)
  const off = await ask(body, { prelude, calls: [seed] })
  assert.strictEqual(off.response, true)
  assert.ok(off.hops.every((h) => !h.detail || !('old' in h.detail)))
  const zero = await ask(body, { prelude, calls: [{ actions: [{ part: 'store', action: 'lag', args: { ms: 0 } }] }, seed] })
  assert.strictEqual(zero.response, true)
})

test('a flush forgets the old copies', async () => {
  const flushed = await ask('return "Item" in t.get_item(Key={"id": "a"})', {
    prelude: 'from katta import kv\nt = kv("links")\ndef seed():\n    t.put_item(Item={"id": "a"})\n',
    calls: [LAG, { module: 'app', function: 'seed' }, { actions: [{ part: 'store', action: 'flush' }] }],
  })
  assert.strictEqual(flushed.response, false)
})

test('expiry is never undone: an item that expired since the old copy was made is gone from it too', async () => {
  const trace = await ask(`
return [c.scan(TableName="links")["Count"], "Item" in t.get_item(Key={"id": "a"})]
`, {
    prelude: 'import time\nfrom katta import kv\nfrom katta.aws import boto3\nt = kv("links")\nc = boto3.client("dynamodb")\ndef seed():\n    t.put_item(Item={"id": "a", "expires": int(time.time()) + 2})\n    t.put_item(Item={"id": "b"})\ndef write():\n    t.put_item(Item={"id": "c"})\n',
    calls: [{ actions: [{ part: 'store', action: 'lag', args: { ms: 5000 } }] }, { module: 'app', function: 'seed' }, { advance_ms: 8000 }, { module: 'app', function: 'write' }, { advance_ms: 0 }],
  })
  // the copy from before `write`: a has expired, b is there, c is not yet
  assert.deepStrictEqual(trace.response, [1, false])
})

test('Azure Table Storage is never old', async () => {
  const trace = await ask('t.put_item(Item={"id": "a"})\nreturn "Item" in t.get_item(Key={"id": "a"})', { parts: [{ ...store(), component: 'azure.table-storage' }], prelude: 'from katta import kv\nt = kv("links")\n' })
  assert.strictEqual(trace.response, true)
})

// ---- Cosmos DB --------------------------------------------------------------------------------------------------
const COSMOS = 'collections:\n  orders:\n    partition_key: /userId\n'
const cosmos = (top = '') => [{ ...K.docsPart('db', top + COSMOS), component: 'azure.cosmos-db' }]
const AZ = `from katta.azure import CosmosClient, DefaultAzureCredential, exceptions
orders = CosmosClient("https://shop.documents.azure.com:443/", DefaultAzureCredential()).get_database_client("shop").get_container_client("orders")
def has():
    try:
        orders.read_item("o1", partition_key="ann")
        return True
    except exceptions.CosmosResourceNotFoundError:
        return False
def count():
    return len(list(orders.query_items("SELECT * FROM c", enable_cross_partition_query=True)))
def write():
    orders.create_item({"id": "o1", "userId": "ann"})
`

// Why another module for the other copy: each module's requests are their own session, as each server copy's are
async function cosmosReads(top, reader) {
  const extraFiles = { 'other.py': `${AZ}\ndef handle():\n    return [has(), count()]\n` }
  const { result } = await K.runWorld({
    code: `${AZ}\ndef handle():\n    return [has(), count()]\n`, extraFiles, parts: cosmos(top),
    calls: [{ actions: [{ part: 'db', action: 'lag' }] }, { module: 'app', function: 'write' }, { module: reader, function: 'handle' }],
  })
  assert.ok(result.ok, JSON.stringify(result.violations))
  const trace = result.traces.at(-1)
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  // the hop says the data was old even when the read found nothing
  cosmosReads.old = trace.hops.some((h) => h.detail && h.detail.old)
  return trace.response
}

test('Cosmos DB: the writer\'s session reads its write, another copy does not, and the level changes that', async () => {
  assert.deepStrictEqual(await cosmosReads('', 'app'), [true, 1])
  assert.deepStrictEqual(await cosmosReads('', 'other'), [false, 0])
  assert.strictEqual(cosmosReads.old, true)
  for (const level of ['Strong', 'BoundedStaleness']) assert.deepStrictEqual(await cosmosReads(`consistency: ${level}\n`, 'other'), [true, 1], level)
  for (const level of ['Eventual', 'ConsistentPrefix']) assert.deepStrictEqual(await cosmosReads(`consistency: ${level}\n`, 'app'), [false, 0], level)
})

test('a wrong consistency, or one on another cloud\'s part, is refused at its line', async () => {
  const refusal = async (part) => {
    const { result } = await K.runWorld({ code: 'def handle():\n    return 1\n', parts: [part] })
    assert.strictEqual(result.ok, false)
    return [result.violations[0].line, result.violations[0].message]
  }
  assert.match((await refusal(cosmos('consistency: Often\n')[0]))[1], /consistency is one of Strong/)
  const [line, message] = await refusal({ ...K.docsPart('db', 'collections:\n  a: {}\nconsistency: Strong\n'), component: 'aws.documentdb' })
  assert.deepStrictEqual([line, /Cosmos DB/.test(message)], [3, true])
})

// ---- the test L-G17 ---------------------------------------------------------------------------------------------
const send = (method, path, status) => ({ type: 'send', method, path, expect: { status }, expectAny: null, captures: [] })
const steps = [send('POST', '/items', 201), send('GET', '/items', 200)]
const visible = [{ id: 'L-S-x-01', atOnceIndex: null, endpoints: [], steps, python: pythonSteps(steps) }]
const APP = `from katta import APIRouter, kv, HTTPException
router = APIRouter()
t = kv("links")

@router.post("/items", status_code=201)
def add():
    t.put_item(Item={"id": "a"})
    return {}

@router.get("/items")
def get():
    if "Item" not in t.get_item(Key={"id": "a"}):
        raise HTTPException(404)
    return {}
`

function row(settings) {
  const lld = settings ? { generic: { settings: { 'L-G17': { reason: 'the problem says a user sees their item', ...settings } }, skips: [] } } : { generic: { settings: {}, skips: [] } }
  return genericTests({ problem: { endpoints: [] }, lld, visible, endpoints: {}, seed: 1, hasModel: false, errors: [] }).find((t) => t.id === 'L-G17')
}

async function judged(t, app = APP) {
  const runtime = await K.getPythonRuntime()
  const setup = {
    seed: 1, latency: K.loadLatencyTable(), files: { 'app.py': app }, parts: [{ name: 'app', kind: 'server', file: 'app.py', copies: 2, arrows: ['store'] }, store()],
    frontdoor: { endpoints: [{ title: 'Add', method: 'POST', path: '/items', called_by: ['u'], response: { status: 201 } }, { title: 'Get', method: 'GET', path: '/items', called_by: ['u'], response: { status: 200 } }], callers: { u: { enter: 'app' } }, caller_names: {} },
  }
  return testResult(t, runTest({ runtime, setup, model: null }, t))
}

test('L-G17 runs the examples that read after a write, with the lag on first', () => {
  const t = row()
  assert.strictEqual(t.runs.length, 1)
  assert.deepStrictEqual([t.visibility, t.needs.what, t.noteOnly], ['visible', 'key-value, document or wide-column database, or SQL standby', true])
  assert.deepStrictEqual(t.runs[0].steps.map((s) => s.fault || s.method), ['lag', 'POST', 'GET'])
  assert.strictEqual(row({ own_writes: true }).noteOnly, undefined)
})

test('a problem that promises nothing gets a note and passes; one that does fails', async () => {
  const noted = await judged(row())
  assert.strictEqual(noted.status, 'pass')
  assert.match(noted.note, /L-S-x-01, step 2: status 404, expected 200.*ConsistentRead=True/)
  const failed = await judged(row({ own_writes: true }))
  assert.deepStrictEqual([failed.status, failed.verdict, failed.note], ['fail', 'Wrong Answer', undefined])
  // the reader sees the note after the redaction
  const shown = redactResult({ verdict: 'Accepted', results: [noted] })
  assert.strictEqual(shown.results[0].note, noted.note)
  const strong = await judged(row({ own_writes: true }), APP.replace('Key={"id": "a"})', 'Key={"id": "a"}, ConsistentRead=True)'))
  assert.deepStrictEqual([strong.status, strong.note], ['pass', undefined])
})

test('a reader exception under the lag is a note too, and no other row can carry one', async () => {
  const crash = APP.replace('if "Item" not in t.get_item(Key={"id": "a"}):\n        raise HTTPException(404)', 't.get_item(Key={"id": "a"})["Item"]')
  const noted = await judged(row(), crash)
  assert.strictEqual(noted.status, 'pass')
  assert.match(noted.note, /step 2/)
  // a note on a row that may not only note is dropped
  const other = testResult({ ...row({ own_writes: true }) }, { failure: null, note: { step: 1, reason: 'x' }, parts: [], traces: [] })
  assert.strictEqual(other.note, undefined)
})

// ---- documents: only a design that asks for a secondary reads old -------------------------------------------------
const MDB = 'collections:\n  users: {}\n'
const mongo = (replicas) => [{ ...K.docsPart('db', MDB), sizes: replicas ? { replicas } : {} }]
const docsAsk = (body, replicas, more = {}) => ask(body, {
  parts: mongo(replicas), calls: [{ actions: [{ part: 'db', action: 'lag' }] }],
  prelude: 'from katta import docs, ReadPreference, ServerSelectionTimeoutError\nusers = docs("users")\n', ...more,
})
const PREFERENCES = ['PRIMARY', 'PRIMARY_PREFERRED', 'SECONDARY', 'SECONDARY_PREFERRED', 'NEAREST']
// each preference right after a write, by with_options and by docs(): what find_one and count_documents see
const EVERY_PREFERENCE = `
users.insert_one({"_id": "a"})
def seen(c):
    try:
        return [c.find_one({"_id": "a"}) is not None, c.count_documents({})]
    except ServerSelectionTimeoutError:
        return "none"
names = ["primary", "primaryPreferred", "secondary", "secondaryPreferred", "nearest"]
return [seen(users), [seen(users.with_options(read_preference=getattr(ReadPreference, p))) for p in ${JSON.stringify(PREFERENCES)}],
        [seen(docs("users", readPreference=n)) for n in names]]
`

test('MongoDB with replicas: only a secondary or nearest read is old', async () => {
  const [plain, objects, names] = (await docsAsk(EVERY_PREFERENCE, 2)).response
  const expected = [[true, 1], [true, 1], [false, 0], [false, 0], [false, 0]]
  assert.deepStrictEqual([plain, objects, names], [[true, 1], expected, expected])
})

test('MongoDB without replicas: every preference reads the primary, and SECONDARY finds no server', async () => {
  const [plain, objects, names] = (await docsAsk(EVERY_PREFERENCE, 0)).response
  const expected = [[true, 1], [true, 1], 'none', [true, 1], [true, 1]]
  assert.deepStrictEqual([plain, objects, names], [[true, 1], expected, expected])
})

test('MongoDB: writes with a secondary preference go to the primary', async () => {
  const trace = await docsAsk(`
c = users.with_options(read_preference=ReadPreference.SECONDARY)
c.insert_one({"_id": "a", "n": 1})
c.update_one({"_id": "a"}, {"$inc": {"n": 1}})
after = c.find_one_and_update({"_id": "a"}, {"$inc": {"n": 1}}, return_document=True)["n"]
return [after, c.delete_one({"_id": "a"}).deleted_count, users.count_documents({})]
`, 1)
  assert.deepStrictEqual(trace.response, [3, 1, 0])
})

test('MongoDB: a wrong read preference is refused as pymongo refuses it', async () => {
  const trace = await docsAsk(`
out = []
for call in (lambda: docs("users", readPreference="secondaries"), lambda: users.with_options(read_preference="secondary")):
    try:
        call()
    except Exception as e:
        out.append(type(e).__name__)
return out
`, 1)
  assert.deepStrictEqual(trace.response, ['ValueError', 'TypeError'])
})

// ---- wide-column: three copies, old when a stated read and the write together wait for no more than them ------------
const CQL = 'CREATE TABLE items (id text, n int, v text, PRIMARY KEY (id, n));'
const cqlAsk = (body, more = {}) => ask(body, {
  parts: [K.cqlPart('db', CQL)], calls: [{ actions: [{ part: 'db', action: 'lag' }] }],
  prelude: `from katta import cql, ConsistencyLevel, SimpleStatement, InvalidRequest
db = cql("db")
ONE, QUORUM, ALL = ConsistencyLevel.ONE, ConsistencyLevel.QUORUM, ConsistencyLevel.ALL
def write(key, level=None, tail=""):
    db.execute(SimpleStatement("INSERT INTO items (id, n, v) VALUES (%s, 1, 'x')" + tail, consistency_level=level), (key,))
def has(key, level=None):
    return db.execute(SimpleStatement("SELECT n FROM items WHERE id = %s", consistency_level=level), (key,)).one() is not None
`, ...more,
})

test('Cassandra: ONE after ONE or an unstated write is old; QUORUM, ALL and an unstated read are new', async () => {
  const trace = await cqlAsk(`
write("a", ONE)
first = [has("a", ONE), has("a", ConsistencyLevel.LOCAL_ONE), has("a", QUORUM), has("a", ALL), has("a")]
write("b")
second = [has("b", ONE), has("b", QUORUM), has("b")]
write("c", QUORUM)
third = [has("c", ONE), has("c", QUORUM)]
write("d", ALL)
return [first, second, third, has("d", ONE)]
`)
  // a ONE write: QUORUM (2 + 1) is not more than three copies, ALL is
  assert.deepStrictEqual(trace.response, [[false, false, false, true, true], [false, true, true], [false, true], true])
})

test('Cassandra: an IF write counts as QUORUM, and a refused one is nothing to see', async () => {
  const trace = await cqlAsk(`
write("a", ONE, " IF NOT EXISTS")
first = [has("a", QUORUM), has("a", ONE)]
write("b", ONE)
write("a", QUORUM, " IF NOT EXISTS")
return [first, has("b", QUORUM)]
`)
  assert.deepStrictEqual(trace.response, [[true, false], false])
})

test('Cassandra: a weak write before a strong one of the same partition is not missed', async () => {
  const trace = await cqlAsk(`
write("a", ONE)
db.execute(SimpleStatement("INSERT INTO items (id, n) VALUES ('a', 2)", consistency_level=QUORUM))
write("c", ONE)
return [has("a", QUORUM), len(db.execute(SimpleStatement("SELECT n FROM items WHERE id = 'a'", consistency_level=QUORUM)).all()) == 2, has("c", QUORUM)]
`)
  assert.deepStrictEqual(trace.response, [true, true, false])
})

test('Cassandra: prepared, bound and session levels are the same opt-in', async () => {
  const trace = await cqlAsk(`
write("a")
query = "SELECT n FROM items WHERE id = ?"
prepared = db.prepare(query)
plain = prepared.bind(("a",))
prepared.consistency_level = ONE
bound = prepared.bind(("a",))
out = [db.execute(plain).one() is None, db.execute(bound).one() is None, db.execute(prepared, ("a",)).one() is None]
bound.consistency_level = QUORUM
out.append(db.execute(bound).one() is None)
db.default_consistency_level = ONE
out.append(db.execute("SELECT n FROM items WHERE id = %s", ("a",)).one() is None)
for level in (ConsistencyLevel.ANY, 42):
    try:
        has("a", level)
    except InvalidRequest:
        out.append("refused")
return out
`)
  assert.deepStrictEqual(trace.response, [false, true, true, false, true, 'refused', 'refused'])
})

test('Cassandra: a cell whose TTL ran out is gone from the old copy too', async () => {
  const trace = await cqlAsk(`
return [db.execute(SimpleStatement("SELECT n, v FROM items WHERE id = %s", consistency_level=ONE), (k,)).one() is None for k in ("a", "b", "c")] + [
        db.execute(SimpleStatement("SELECT v FROM items WHERE id = %s", consistency_level=ONE), ("b",)).one().v]
`, {
    extraFiles: {
      'other.py': `from katta import cql
db = cql("db")
def seed():
    db.execute("INSERT INTO items (id, n, v) VALUES ('a', 1, 'x') USING TTL 2")
    db.execute("INSERT INTO items (id, n) VALUES ('b', 1)")
    db.execute("UPDATE items USING TTL 2 SET v = 'y' WHERE id = 'b' AND n = 1")
def more():
    db.execute("INSERT INTO items (id, n) VALUES ('c', 1)")
`,
    },
    calls: [{ actions: [{ part: 'db', action: 'lag', args: { ms: 5000 } }] }, { module: 'other', function: 'seed' }, { advance_ms: 8000 }, { module: 'other', function: 'more' }],
  })
  // the copy from before `more`: row a and b's cell v have expired, b's row is there, c is not yet
  assert.deepStrictEqual(trace.response, [true, false, true, null])
})

test('the Bigtable client reads the newest under the lag', async () => {
  const { result } = await K.runWorld({
    code: `from katta.gcp import bigtable

def handle():
    table = bigtable.Client(project="p", admin=True).instance("i").table("items")
    row = table.direct_row(b"a")
    row.set_cell("f", b"c", b"x")
    row.commit()
    return table.read_row(b"a") is not None
`,
    parts: [{ ...K.cqlPart('db', 'CREATE TABLE items (id text PRIMARY KEY, f text);'), component: 'gcp.bigtable' }],
    calls: [{ actions: [{ part: 'db', action: 'lag' }] }, { module: 'app', function: 'handle' }],
  })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.deepStrictEqual([result.traces.at(-1).error, result.traces.at(-1).response], [null, true])
})

test('a note names the way that fits the part', () => {
  const { noteOf } = require('../judge2/lld/transformers/old_reads')
  const failure = { source: 'L-S-x-01', step: 1, reason: 'status 404' }
  const note = (kind, component) => noteOf(failure, [{ name: 'db', kind, component }])
  assert.match(note('document-database'), /from the primary/)
  assert.doesNotMatch(note('document-database'), /Cosmos/)
  assert.match(note('document-database', 'azure.cosmos-db'), /consistency: Strong/)
  assert.match(noteOf({ ...failure, trace: { hops: [{ part: 'db', operation: 'az.read' }] } }, [{ name: 'db', kind: 'document-database' }]), /consistency: Strong/)
  assert.match(note('wide-column-database'), /QUORUM/)
  assert.match(note('key-value-store'), /ConsistentRead=True/)
  assert.doesNotMatch(note('key-value-store', 'azure.table-storage'), /ConsistentRead/)
})

// ---- SQL: only a connection that asks for a standby reads old (libpq's target_session_attrs) ------------------------
const SCHEMA = 'CREATE TABLE items (id TEXT PRIMARY KEY, n INT);'
const pg = (replicas, more = {}) => ({ ...K.sqlPart('db', SCHEMA), sizes: replicas ? { replicas } : {}, ...more })
const SQL_LAG = { actions: [{ part: 'db', action: 'lag' }] }
const PG = `from katta import sql, Error, OperationalError, InternalError, InFailedSqlTransaction
db = sql("db")
standby = sql("db", target_session_attrs="prefer-standby")
def add(key):
    db.execute("INSERT INTO items (id, n) VALUES (%s, 1)", (key,))
def seen(c):
    return [r[0] for r in c.execute("SELECT id FROM items ORDER BY id").fetchall()]
def refused(call):
    try:
        call()
    except Error as e:
        return [type(e).__name__, e.sqlstate, str(e)]
`
const pgAsk = (body, { replicas = 1, part, ...more } = {}) => ask(body, { parts: [part || pg(replicas)], calls: [SQL_LAG], prelude: PG, ...more })
const olds = (trace) => trace.hops.filter((h) => h.detail && h.detail.old).length

test('SQL: a standby is a moment behind; a plain connection and every word for the primary read the newest', async () => {
  const trace = await pgAsk(`
add("a")
return [seen(db)] + [seen(sql("db", target_session_attrs=v)) for v in (None, "any", "primary", "read-write", "prefer-standby", "standby", "read-only")]
`)
  assert.deepStrictEqual(trace.response, [['a'], ['a'], ['a'], ['a'], ['a'], [], [], []])
  assert.strictEqual(olds(trace), 3)
})

test('SQL: a wrong target_session_attrs fails at connect as libpq does', async () => {
  const trace = await pgAsk('return [refused(lambda: sql("db", target_session_attrs=v)) for v in ("replica", 1)]')
  assert.deepStrictEqual(trace.response, ['replica', 1].map((v) => ['OperationalError', null, `connection failed: invalid target_session_attrs value: "${v}"`]))
})

test('SQL without a replica: prefer-standby is the primary and never old; standby and read-only find no server', async () => {
  const trace = await ask(`
add("a")
return [seen(standby), standby.execute("INSERT INTO items (id) VALUES ('b')").rowcount] + [refused(lambda: sql("db", target_session_attrs=v))[2] for v in ("standby", "read-only")]
`, { parts: [pg(0)], calls: [SQL_LAG], prelude: PG })
  const lead = 'connection failed: connection to server for "db" failed: '
  assert.deepStrictEqual(trace.response, [['a'], 1, `${lead}server is not in hot standby mode`, `${lead}session is not read-only`])
  assert.ok(trace.hops.every((h) => !h.detail || (!('old' in h.detail) && !('standby' in h.detail))))
})

test('SQL: a standby refuses every write and FOR UPDATE with 25006, and its transaction holds nothing on the primary', async () => {
  const trace = await pgAsk(`
writes = ["INSERT INTO items (id) VALUES ('x')", "UPDATE items SET n = 2", "DELETE FROM items", "SELECT id FROM items FOR UPDATE"]
out = [refused(lambda: standby.execute(q))[1:] for q in writes]
with standby.transaction():
    first = seen(standby)
    add("a")
    second = seen(standby)
standby.execute("BEGIN")
failed = refused(lambda: standby.execute("DELETE FROM items"))[0]
after = refused(lambda: seen(standby))[0]
standby.execute("ROLLBACK")
return [out, [first, second], failed, after, seen(db), seen(standby)]
`, { calls: [] })
  const [writes, reads, failed, after, primary, again] = trace.response
  assert.deepStrictEqual(writes, ['INSERT', 'UPDATE', 'DELETE', 'SELECT FOR UPDATE'].map((w) => ['25006', `cannot execute ${w} in a read-only transaction`]))
  // two reads of one standby transaction both work, and the second sees what was committed between them
  assert.deepStrictEqual([reads, failed, after, primary, again], [[[], ['a']], 'ReadOnlySqlTransaction', 'InFailedSqlTransaction', ['a'], ['a']])
})

for (const [what, calls, committed] of [['on', [SQL_LAG], []], ['off', [], ['a']]]) {
  test(`SQL: a standby never shows uncommitted rows, lag ${what}, and the primary's transaction is not disturbed`, async () => {
    const trace = await pgAsk(`
add("a")
with db.transaction():
    add("b")
    during = seen(standby)
    with standby.transaction():
        again = seen(standby)
    add("c")
    mine = seen(db)
return [during, again, mine, seen(db), seen(standby)]
`, { calls })
    assert.deepStrictEqual(trace.response, [committed, committed, ['a', 'b', 'c'], ['a', 'b', 'c'], what === 'on' ? [] : ['a', 'b', 'c']])
    assert.ok(trace.hops.some((h) => h.operation === 'COMMIT' && !h.detail.standby))
  })
}

test('SQL in a race: a standby never shows another request\'s uncommitted rows', async () => {
  const runtime = await K.getPythonRuntime()
  const code = `from katta import sql, Rollback
db = sql("db")
standby = sql("db", target_session_attrs="prefer-standby")
def write():
    with db.transaction():
        db.execute("INSERT INTO items (id, n) VALUES ('a', 1)")
        db.execute("SELECT n FROM items WHERE id = 'a'")
        raise Rollback()
def read():
    return [len(standby.execute("SELECT id FROM items").fetchall()) for _ in range(3)]
`
  const result = runtime.runRace({ seed: 3, latency: K.loadLatencyTable(), files: { 'app.py': code }, parts: [pg(1)], setup: [],
    requests: [{ module: 'app', function: 'write' }, { module: 'app', function: 'read' }] })
  assert.ok(result.ok, JSON.stringify(result))
  assert.ok(result.schedules.length > 1)
  for (const s of result.schedules) assert.deepStrictEqual(s.responses.map((r) => r.error ?? r.response), [null, [0, 0, 0]], s.label)
})

test('SQL: the lag passes with the clock, reads the state before the earliest commit within it, and off it is not behind', async () => {
  const more = { extraFiles: { 'other.py': `${PG}\ndef a():\n    add("a")\ndef b():\n    with db.transaction():\n        add("b")\ndef c():\n    add("c")\n` } }
  const call = (name) => ({ module: 'other', function: name })
  const calls = [SQL_LAG, call('a'), { advance_ms: 700 }, call('b'), call('c')]
  assert.deepStrictEqual((await pgAsk('return seen(standby)', { ...more, calls })).response, [])
  assert.deepStrictEqual((await pgAsk('return seen(standby)', { ...more, calls: [...calls, { advance_ms: 400 }] })).response, ['a'])
  const later = await pgAsk('return seen(standby)', { ...more, calls: [...calls, { advance_ms: 1001 }] })
  assert.deepStrictEqual([later.response, olds(later)], [['a', 'b', 'c'], 0])
  const off = await pgAsk('return seen(standby)', { ...more, calls: [call('a'), call('b')] })
  assert.deepStrictEqual([off.response, olds(off)], [['a', 'b'], 0])
})

test('SQL: a flush empties the standby too, and a killed database has no standby', async () => {
  const seed = { module: 'app', function: 'seed' }
  const extra = `${PG}def seed():\n    add("a")\n`
  const flushed = await ask('return seen(standby)', { parts: [pg(1)], calls: [SQL_LAG, seed, { actions: [{ part: 'db', action: 'flush' }] }], prelude: extra })
  assert.deepStrictEqual([flushed.response, olds(flushed)], [[], 0])
  const down = await ask('return [refused(lambda: seen(standby))[0], refused(lambda: seen(db))[0]]', { parts: [pg(1)], calls: [{ actions: [{ part: 'db', action: 'kill' }] }], prelude: PG })
  assert.deepStrictEqual(down.response, ['OperationalError', 'OperationalError'])
})

test('SQL: a transaction left open on a standby ends with its request', async () => {
  const trace = await pgAsk('standby.execute("BEGIN")\nreturn seen(standby)', { calls: [] })
  assert.deepStrictEqual(trace.hops.at(-1).operation, 'ROLLBACK')
})

test('SQL: Spanner is never behind', async () => {
  const trace = await pgAsk('add("a")\nreturn seen(standby)', { part: pg(1, { component: 'gcp.spanner' }) })
  assert.deepStrictEqual([trace.response, olds(trace)], [['a'], 0])
})

test('the data warehouse has no standby and no lag', async () => {
  const { result } = await K.runWorld({
    code: 'from katta import warehouse\nw = warehouse("w")\n\ndef handle():\n    w.load_rows("events", [{"name": "view"}])\n    return len(w.query("SELECT name FROM events"))\n',
    parts: [K.warehousePart('w', 'CREATE TABLE events (name TEXT);')],
  })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.deepStrictEqual(result.traces.at(-1).response, 1)
  const lagged = await K.runWorld({ code: 'def handle():\n    return 1\n', parts: [K.warehousePart('w', 'CREATE TABLE events (name TEXT);')], calls: [{ actions: [{ part: 'w', action: 'lag' }] }] })
  assert.match(lagged.result.action_results[0].error, /cannot lag/)
})

test('L-G17 runs for a SQL database only when the design reads its standby, and the note then says so', async () => {
  const runtime = await K.getPythonRuntime()
  const app = (read, note = '') => `from katta import APIRouter, sql, HTTPException
router = APIRouter()
db = sql("db")
# sql("db", target_session_attrs="prefer-standby") reads from a replica
${note}

@router.post("/items", status_code=201)
def add():
    db.execute("INSERT INTO items (id) VALUES ('a')")
    return {}

@router.get("/items")
def get():
    if not ${read}.execute("SELECT id FROM items").fetchone():
        raise HTTPException(404)
    return {}
`
  const run = (code, replicas) => {
    const setup = {
      seed: 1, latency: K.loadLatencyTable(), files: { 'app.py': code }, parts: [{ name: 'app', kind: 'server', file: 'app.py', copies: 2, arrows: ['db'] }, pg(replicas)],
      frontdoor: { endpoints: [{ title: 'Add', method: 'POST', path: '/items', called_by: ['u'], response: { status: 201 } }, { title: 'Get', method: 'GET', path: '/items', called_by: ['u'], response: { status: 200 } }], callers: { u: { enter: 'app' } }, caller_names: {} },
    }
    return testResult(row(), runTest({ runtime, setup, model: null }, row()))
  }
  const standby = app('standby', 'standby = sql("db", target_session_attrs="prefer-standby")')
  const skip = 'A read right after a write may be old: your design has no key-value, document or wide-column database, or SQL standby'
  assert.deepStrictEqual([run(app('db'), 1).status, run(app('db'), 1).summary], ['skip', skip])
  assert.strictEqual(run(standby, 0).status, 'skip')
  const noted = run(standby, 1)
  assert.strictEqual(noted.status, 'pass')
  assert.match(noted.note, /status 404.*leave out target_session_attrs/)
})

// ---- review of PR 289 -----------------------------------------------------------------------------------------
test('a ReadPreference object, shared by every world, cannot be changed', async () => {
  const body = `
out = []
for change in (lambda: setattr(ReadPreference.SECONDARY, "mongos_mode", "primary"), lambda: setattr(ReadPreference.SECONDARY, "other", 1)):
    try:
        change()
        out.append("changed")
    except AttributeError:
        out.append("refused")
return out
`
  assert.deepStrictEqual((await docsAsk(body, 2)).response, ['refused', 'refused'])
  const [plain, objects] = (await docsAsk(EVERY_PREFERENCE, 2)).response
  assert.deepStrictEqual([plain, objects[2]], [[true, 1], [false, 0]])
})

const PAIRS = 'CREATE TABLE items (id text, n int, v text, PRIMARY KEY (id, n));\nCREATE TABLE other (id text PRIMARY KEY, v text);'

test('Cassandra: a strong write to another partition or table does not bring a weak one up to date', async () => {
  const trace = await cqlAsk(`
def other(key):
    db.execute(SimpleStatement("INSERT INTO other (id, v) VALUES (%s, 'x')", consistency_level=QUORUM), (key,))
write("a", ONE)
write("b", QUORUM)
other("a")
first = [has("a", QUORUM), has("b", QUORUM), has("a")]
write("c", QUORUM)
write("c", ONE)
db.execute(SimpleStatement("DELETE FROM items WHERE id = %s", consistency_level=ONE), ("b",))
return first + [has("c", QUORUM), has("b", QUORUM), has("b", ALL)]
`, { parts: [K.cqlPart('db', PAIRS)] })
  // c: the QUORUM write is seen; b: deleted at ONE, so a QUORUM read may still find it
  assert.deepStrictEqual(trace.response, [false, true, true, true, true, false])
})

test('a write that raises is not kept: no read is behind it', async () => {
  const cass = await cqlAsk(`
write("a")
try:
    db.execute("INSERT INTO items (id, n, v) VALUES (%s, 'no', 'x')", ("z",))
except InvalidRequest:
    pass
return has("a", ONE)
`)
  assert.strictEqual(cass.response, false)
  const seed = { module: 'app', function: 'seed' }
  const later = async (prelude, parts, part) => {
    const trace = await ask('return fail_then_read()', { parts, prelude, calls: [{ actions: [{ part, action: 'lag' }] }, seed, { advance_ms: 1001 }] })
    return [trace.response, olds(trace)]
  }
  assert.deepStrictEqual(await later(`from katta import cql, ConsistencyLevel, SimpleStatement, InvalidRequest
db = cql("db")
def seed():
    db.execute("INSERT INTO items (id, n) VALUES ('a', 1)")
def fail_then_read():
    try:
        db.execute("INSERT INTO items (id, n) VALUES ('z', 'no')")
    except InvalidRequest:
        pass
    return db.execute(SimpleStatement("SELECT n FROM items WHERE id = 'a'", consistency_level=ConsistencyLevel.ONE)).one() is None
`, [K.cqlPart('db', PAIRS)], 'db'), [false, 0])
  assert.deepStrictEqual(await later(`from katta import kv
t = kv("links")
def seed():
    t.put_item(Item={"id": "a"})
def fail_then_read():
    try:
        t.put_item(Item={"id": "a"}, ConditionExpression="attribute_not_exists(id)")
    except Exception:
        pass
    return "Item" not in t.get_item(Key={"id": "a"})
`, [store()], 'store'), [false, 0])
  assert.deepStrictEqual(await later(`from katta import docs, ReadPreference
users = docs("users", readPreference="secondary")
def seed():
    users.insert_one({"_id": "a"})
def fail_then_read():
    try:
        users.insert_one({"_id": "a"})
    except Exception:
        pass
    return users.find_one({"_id": "a"}) is None
`, mongo(1), 'db'), [false, 0])
  // an ordered insert_many that fails half done did write
  const half = await docsAsk(`
users.insert_one({"_id": "a"})
try:
    users.insert_many([{"_id": "b"}, {"_id": "a"}])
except Exception:
    pass
return users.with_options(read_preference=ReadPreference.SECONDARY).count_documents({})
`, 1)
  assert.strictEqual(half.response, 0)
  const sqlFailed = await pgAsk(`
with db.transaction():
    add("z")
    raise Rollback()
return seen(standby)
`, { prelude: `${PG}from katta import Rollback\n` })
  assert.deepStrictEqual([sqlFailed.response, olds(sqlFailed)], [[], 0])
})

test('Cosmos DB: a read given a write\'s session token sees that write and all before it', async () => {
  const other = `${AZ}
def read(key, token=None):
    try:
        orders.read_item(key, partition_key="ann", **({"session_token": token} if token else {}))
        return True
    except exceptions.CosmosResourceNotFoundError:
        return False
def last():
    return orders.client_connection.last_response_headers["x-ms-session-token"]
def handle(tokens):
    one, two, gone = tokens
    listed = lambda token: len(list(orders.query_items("SELECT * FROM c", partition_key="ann", session_token=token)))
    return [read("o1"), read("o1", one), read("o2", one), read("o2", two), listed(two), read("o1", gone),
            len(orders.read_items([("o2", "ann")], session_token=two)), len(list(orders.read_all_items(session_token=one)))]
`
  const code = `${AZ}
from other import handle as reads
def put(key):
    return orders.create_item({"id": key, "userId": "ann"}).get_response_headers()["x-ms-session-token"]
def handle():
    one, two = put("o1"), put("o2")
    orders.delete_item("o1", partition_key="ann")
    return reads([one, two, orders.client_connection.last_response_headers["x-ms-session-token"]])
`
  const { result } = await K.runWorld({ code, extraFiles: { 'other.py': other }, parts: cosmos(), calls: [{ actions: [{ part: 'db', action: 'lag' }] }, { module: 'app', function: 'handle' }] })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(result.traces.at(-1).error, null, JSON.stringify(result.traces.at(-1).error))
  // called in the writer's own session here, so every read is new; the reads from another copy are below
  assert.deepStrictEqual(result.traces.at(-1).response, [false, false, true, true, 1, false, 1, 1])
  const split = await K.runWorld({
    code: `${AZ}
def handle():
    a = orders.create_item({"id": "o1", "userId": "ann"}).get_response_headers()["x-ms-session-token"]
    b = orders.create_item({"id": "o2", "userId": "ann"}).get_response_headers()["x-ms-session-token"]
    orders.delete_item("o1", partition_key="ann")
    return [a, b, orders.client_connection.last_response_headers["x-ms-session-token"]]
`,
    extraFiles: { 'other.py': `${other.replace('def handle(tokens):', 'def check(tokens):')}\nfrom app import handle as write\n` },
    parts: cosmos(), calls: [{ actions: [{ part: 'db', action: 'lag' }] }, { module: 'app', function: 'handle' }, { module: 'other', function: 'check', args: [['0:-1#1', '0:-1#2', '0:-1#3']] }],
  })
  assert.ok(split.result.ok, JSON.stringify(split.result.violations))
  assert.deepStrictEqual(split.result.traces.at(-2).response, ['0:-1#1', '0:-1#2', '0:-1#3'])
  // no token: nothing yet; o1's token: o1 only; o2's: both, though the delete is newer; the delete's: o1 is gone
  assert.deepStrictEqual(split.result.traces.at(-1).response, [false, true, false, true, 2, false, 1, 1])
})

// ---- a note only where a read was old ---------------------------------------------------------------------------
const two = (path) => ({ id: `L-S-x-${path}`, atOnceIndex: null, endpoints: [], steps: [send('POST', '/items', 201), send('GET', path, 200)] })
const both = ['/broken', '/items'].map((p) => ({ ...two(p), python: pythonSteps(two(p).steps) }))
const BROKEN = `${APP}
@router.get("/broken")
def broken():
    t.get_item(Key={"id": "a"}, ConsistentRead=True)
    raise HTTPException(500)
`

async function judgedBoth(examples, ownWrites) {
  const runtime = await K.getPythonRuntime()
  const settings = ownWrites ? { 'L-G17': { reason: 'x', own_writes: true } } : {}
  const endpoints = ['/items', '/broken'].map((path) => ({ title: path, method: 'GET', path, called_by: ['u'], response: { status: 200 } }))
  const t = genericTests({ problem: { endpoints: [] }, lld: { generic: { settings, skips: [] } }, visible: examples, endpoints: {}, seed: 1, hasModel: false, errors: [] }).find((x) => x.id === 'L-G17')
  const setup = {
    seed: 1, latency: K.loadLatencyTable(), files: { 'app.py': BROKEN }, parts: [{ name: 'app', kind: 'server', file: 'app.py', copies: 2, arrows: ['store'] }, store()],
    frontdoor: { endpoints: [{ title: 'Add', method: 'POST', path: '/items', called_by: ['u'], response: { status: 201 } }, ...endpoints], callers: { u: { enter: 'app' } }, caller_names: {} },
  }
  return testResult(t, runTest({ runtime, setup, model: null }, t))
}

test('a plain bug with no old read gives no note; the note comes from the run that read old data', async () => {
  const plain = await judgedBoth([both[0]])
  assert.deepStrictEqual([plain.status, plain.note], ['pass', undefined])
  assert.match((await judgedBoth(both)).note, /L-S-x-\/items, step 2: status 404/)
  const failed = await judgedBoth([both[0]], true)
  assert.strictEqual(failed.status, 'fail')
})

test('the host is told of an old read, also one made in a race', async () => {
  const runtime = await K.getPythonRuntime()
  const app = `${APP}
@router.put("/items")
def touch():
    t.put_item(Item={"id": "b"})
    t.get_item(Key={"id": "b"})
    return {}
`
  const setup = {
    seed: 1, latency: K.loadLatencyTable(), files: { 'app.py': app }, parts: [{ name: 'app', kind: 'server', file: 'app.py', copies: 2, arrows: ['store'] }, store()],
    frontdoor: { endpoints: [{ title: 'Put', method: 'PUT', path: '/items', called_by: ['u'], response: { status: 200 } }], callers: { u: { enter: 'app' } }, caller_names: {} },
  }
  const put = { send: { method: 'PUT', path: '/items' } }
  const lag = { actions: [{ part: 'store', action: 'lag' }] }
  assert.strictEqual(runtime.runTest({ ...setup, steps: [put] }).old_read, undefined)
  assert.strictEqual(runtime.runTest({ ...setup, steps: [lag, put] }).old_read, true)
  const raced = runtime.runTest({ ...setup, steps: [lag, { at_once: [put, put] }] })
  const schedules = raced.steps.at(-1).at_once.schedules
  assert.ok(schedules.length && schedules.every((x) => x.old_read), JSON.stringify(raced.steps.at(-1).at_once))
})

test('SQL: a target_session_attrs value built at run time is judged, also first connected inside a transaction', async () => {
  const code = `from katta import sql
db = sql("db")

def handle():
    with db.transaction():
        db.execute("INSERT INTO items (id, n) VALUES ('a', 1)")
        standby = sql("db", target_session_attrs="-".join(["prefer", "standby"]))
        return standby.execute("SELECT count(*) FROM items").fetchone()[0]
`
  const trace = (await K.runWorld({ code, parts: [pg(1)], calls: [SQL_LAG, { module: 'app', function: 'handle' }] })).result.traces.at(-1)
  assert.deepStrictEqual([trace.error, trace.response, olds(trace)], [null, 0, 0])
  const { mayBeOld } = require('../judge2/lld/transformers/old_reads')
  assert.strictEqual(mayBeOld(pg(1), { 'app.py': code }), true)
  assert.strictEqual(mayBeOld(pg(1), { 'app.py': '# target_session_attrs="standby"\n' }), false)
})

// ---- three wrong designs that only L-G17 catches --------------------------------------------------------------------
// Why here and not in content/: content is frozen. Each is a correct design with one line made weaker, judged by the
// whole suite of its problem with L-G17 made to fail (own_writes: true, set here on a copy of lld.yaml's data)
const fs = require('node:fs')
const path = require('node:path')
const { checkProblemFiles } = require('../judge2/lld/load/problemFiles')
const { prepareSuite } = require('../judge2/lld/runner/suite')
const { judgeDesign } = require('../judge2/lld/runner/runner')
const { loadDesigns } = require('../judge2/lld/calibrate/designs')
const PROBLEMS = path.join(__dirname, '../../content/problems2')

async function judgeWithPromise(slug, name, edit) {
  const files = checkProblemFiles(slug)
  assert.deepStrictEqual(files.errors, [])
  const lld = structuredClone(files.lld)
  lld.generic.settings = { ...lld.generic.settings, 'L-G17': { reason: 'the problem says an answered write is seen', own_writes: true } }
  const suite = prepareSuite({ ...files, lld, model: fs.readFileSync(path.join(PROBLEMS, slug, 'lld/model.py'), 'utf8') })
  assert.deepStrictEqual(suite.errors, [])
  const designs = loadDesigns(slug, { root: PROBLEMS })
  const r = await judgeDesign({ ...designs.design(name, edit), suite: { ...suite, problem: files.problem }, runtime: await K.getPythonRuntime(), latency: K.loadLatencyTable(), include: 'all' })
  assert.deepStrictEqual(r.errors || [], [])
  return { verdict: r.verdict, failed: r.results.filter((x) => x.status === 'fail').map((x) => x.id) }
}

// Why the count: a rename in the design must not leave the edit doing nothing
const replaced = (file, from, to, count) => (files) => {
  assert.strictEqual(files[file].split(from).length - 1, count, `${file}: ${from}`)
  return { ...files, [file]: files[file].split(from).join(to) }
}

for (const [what, slug, name, edit] of [
  ['a key-value read without ConsistentRead', 'playstation-order', 'correct/kv-key-is-order',
    replaced('order_server.py', 'table.get_item(Key={"order_id": order_id}, ConsistentRead=True).get("Item")', 'table.get_item(Key={"order_id": order_id}).get("Item")', 1)],
  ['wide-column reads at ConsistencyLevel.ONE', 'chat-message-store', 'correct/wide-column-three-tables',
    (files) => replaced('chat_server.py', '        return session.execute(statement, values)\n', '        if statement.startswith("SELECT"):\n            statement = SimpleStatement(statement, consistency_level=ConsistencyLevel.ONE)\n        return session.execute(statement, values)\n', 1)(
      replaced('chat_server.py', 'from katta import DriverException, NoHostAvailable\n', 'from katta import ConsistencyLevel, DriverException, NoHostAvailable, SimpleStatement\n', 1)(files))],
  ['a SQL read from the standby', 'playstation-order', 'correct/sql-unique-key',
    (files) => replaced('order_server.py', 'row = db.execute("SELECT product_ids', 'row = standby.execute("SELECT product_ids', 1)(
      replaced('order_server.py', 'db = sql("order_db")\n', 'db = sql("order_db")\nstandby = sql("order_db", target_session_attrs="prefer-standby")\n', 1)(files))],
]) {
  test(`${slug}: ${what} fails L-G17 and no other test`, async () => {
    assert.deepStrictEqual(await judgeWithPromise(slug, name), { verdict: 'Accepted', failed: [] })
    assert.deepStrictEqual(await judgeWithPromise(slug, name, edit), { verdict: 'Wrong Answer', failed: ['L-G17'] })
  })
}
