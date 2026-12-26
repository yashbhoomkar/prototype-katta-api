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
  assert.deepStrictEqual([t.visibility, t.needs.what, t.noteOnly], ['visible', 'key-value, document or wide-column database', true])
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
