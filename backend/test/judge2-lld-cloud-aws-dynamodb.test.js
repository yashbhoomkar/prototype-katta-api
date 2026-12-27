// tests: `katta.aws` DynamoDB and DynamoDB Streams: every operation of the official list is there, the client changes
// the same table at the same price as kv() does, and what only boto3 has (typed values, the resource, indexes, scans,
// batches, transactions, PartiQL, streams) behaves as the service does. No cloud is called.
const { test, before } = require('node:test')
const assert = require('node:assert')
const K = require('./judge2LldKit')
const { officialList, coverage } = require('./judge2LldCloudKit')
const { buildDesign } = require('../judge2/lld/build/build')

let runtime
before(async () => { runtime = await K.getPythonRuntime() })

const LIST = officialList('aws')
const TABLES = `tables:
  orders:
    partition_key: {name: user, type: S}
    sort_key: {name: at, type: N}
    indexes:
      - {name: by_status, partition_key: {name: status, type: S}, sort_key: {name: at, type: N}}
  links:
    partition_key: {name: id, type: S}
    ttl_attribute: expires
    stream: NEW_AND_OLD_IMAGES
`
const parts = () => [K.kvPart('store', TABLES)]
// management in the list, but application code reads them
const ANSWERED = ['dynamodb.DescribeTable', 'dynamodb.ListTables']
const REFUSED = ['dynamodb.SearchVectors', 'dynamodb.StartBulkPutItems']

async function respond(code, opts = {}) {
  const { trace, result } = await K.runWorld({ code, parts: parts(), ...opts })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return trace.response
}

// Why first in the file: the runtime is shared, so this only means something before any test imports a library
test('a design without katta.aws and without a stream loads none of it', async () => {
  await respond('from katta import kv\ndef handle():\n    kv("links").put_item(Item={"id": "a"})\n    return 1\n', { parts: [K.kvPart('store', 'tables:\n  links:\n    partition_key: {name: id, type: S}\n')] })
  assert.deepStrictEqual(runtime.evalTrusted('import sys\nsorted(m for m in sys.modules if m.startswith("katta.cloud.") or m.endswith("_dynamo"))'), [])
})

test('every listed DynamoDB operation exists, takes its parameters, or says where to set it', async () => {
  assert.ok(runtime.evalTrusted('from katta.cloud import aws\nlist(aws.FINISHED)').includes('aws.dynamodb'))
  coverage(runtime, { cloud: 'aws', library: 'katta.aws', file: 'from katta.aws import boto3', parts: parts(), finished: ['aws.dynamodb'], elsewhere: ANSWERED, prelude: `
clients = {name: names["boto3"].client(name) for name in ("dynamodb", "dynamodbstreams")}
class ByWireName:
    def __init__(self, client):
        self.client, self.reverse = client, {wire: method for method, wire in client.meta.method_to_api_mapping.items()}
    def __getattr__(self, wire):
        return getattr(self.client, self.reverse[wire], None) if wire in self.reverse else None
def find(service, cls):
    return ByWireName(clients[cls])
def make(service, cls):
    return clients[cls]
ERROR = names["ClientError"]
` })
})

const PRELUDE = `from katta.aws import boto3, ClientError, Key, Attr
from decimal import Decimal

def code(call):
    try:
        call()
    except ClientError as e:
        return e.response["Error"]["Code"]
    return "none"

def handle():
    db = boto3.resource("dynamodb")
    orders, links = db.Table("orders"), db.Table("links")
    c = boto3.client("dynamodb")
`

// One line for every operation the client answers: a method that only exists and crashes would pass the signature check
const CALLS = {
  PutItem: 'c.put_item(TableName="links", Item={"id": {"S": "a"}, "n": {"N": "1"}, "tags": {"SS": ["x"]}})',
  GetItem: 'assert c.get_item(TableName="links", Key={"id": {"S": "a"}}, ConsistentRead=True)["Item"]["n"] == {"N": "1"}',
  UpdateItem: 'assert c.update_item(TableName="links", Key={"id": {"S": "a"}}, UpdateExpression="ADD n :one", ExpressionAttributeValues={":one": {"N": "1"}}, ReturnValues="ALL_NEW")["Attributes"]["n"] == {"N": "2"}',
  DeleteItem: 'c.delete_item(TableName="links", Key={"id": {"S": "a"}})',
  Query: 'orders.put_item(Item={"user": "u", "at": 1, "status": "new"}); assert orders.query(KeyConditionExpression=Key("user").eq("u"))["Count"] == 1',
  Scan: 'assert orders.scan(FilterExpression=Attr("status").is_in(["new"]))["ScannedCount"] == 1',
  BatchWriteItem: 'assert db.batch_write_item(RequestItems={"orders": [{"PutRequest": {"Item": {"user": "u", "at": 2}}}], "links": [{"PutRequest": {"Item": {"id": "b"}}}]})["UnprocessedItems"] == {}',
  BatchGetItem: 'assert len(db.batch_get_item(RequestItems={"orders": {"Keys": [{"user": "u", "at": 2}]}, "links": {"Keys": [{"id": "zz"}]}})["Responses"]["orders"]) == 1',
  TransactWriteItems: 'c.transact_write_items(TransactItems=[{"Delete": {"TableName": "links", "Key": {"id": {"S": "b"}}}}, {"ConditionCheck": {"TableName": "orders", "Key": {"user": {"S": "u"}, "at": {"N": "2"}}, "ConditionExpression": "attribute_exists(#u)", "ExpressionAttributeNames": {"#u": "user"}}}])',
  TransactGetItems: 'assert c.transact_get_items(TransactItems=[{"Get": {"TableName": "links", "Key": {"id": {"S": "b"}}}}])["Responses"] == [{}]',
  ExecuteStatement: 'c.execute_statement(Statement="INSERT INTO links VALUE {\'id\': \'p\', \'n\': 1}"); assert c.execute_statement(Statement="SELECT * FROM links WHERE id = ?", Parameters=[{"S": "p"}])["Items"] == [{"id": {"S": "p"}, "n": {"N": "1"}}]',
  BatchExecuteStatement: 'assert c.batch_execute_statement(Statements=[{"Statement": "UPDATE links SET n = n - 1 WHERE id = \'p\'"}, {"Statement": "UPDATE links SET n = 1 WHERE id = \'none\'"}])["Responses"][1]["Error"]["Code"] == "ConditionalCheckFailed"',
  ExecuteTransaction: 'c.execute_transaction(TransactStatements=[{"Statement": "DELETE FROM links WHERE id = \'p\'"}]); assert "Item" not in links.get_item(Key={"id": "p"})',
  DescribeEndpoints: 'assert c.describe_endpoints()["Endpoints"][0]["CachePeriodInMinutes"] == 1440',
  DescribeTable: 'assert [k["KeyType"] for k in c.describe_table(TableName="orders")["Table"]["KeySchema"]] == ["HASH", "RANGE"]',
  ListTables: 'assert c.list_tables(Limit=1) ["LastEvaluatedTableName"] == "links" and [t.name for t in db.tables.all()] == ["links", "orders"]',
  ListStreams: 's = boto3.client("dynamodbstreams"); arn = s.list_streams()["Streams"][0]["StreamArn"]',
  DescribeStream: 'shard = s.describe_stream(StreamArn=arn)["StreamDescription"]["Shards"][0]["ShardId"]',
  GetShardIterator: 'it = s.get_shard_iterator(StreamArn=arn, ShardId=shard, ShardIteratorType="TRIM_HORIZON")["ShardIterator"]',
  GetRecords: 'assert [r["eventName"] for r in s.get_records(ShardIterator=it, Limit=3)["Records"]] == ["INSERT", "MODIFY", "REMOVE"]',
}

test('every DynamoDB operation the client answers runs', async () => {
  const listed = LIST['aws.dynamodb'].operations.filter((o) => o.use === 'run-time').map((o) => o.name)
  const wanted = [...listed, ...ANSWERED].filter((n) => !REFUSED.includes(n)).map((n) => n.split('.')[1])
  assert.deepStrictEqual(Object.keys(CALLS).sort(), [...new Set(wanted)].sort())
  await respond(`${PRELUDE}${Object.values(CALLS).map((line) => `    ${line}\n`).join('')}    return "ok"\n`)
})

test('indexes, paging, scans, capacity and the batch writer', async () => {
  const r = await respond(`${PRELUDE}
    with orders.batch_writer(overwrite_by_pkeys=["user", "at"]) as batch:
        for i in range(1, 31):
            batch.put_item(Item={"user": "a", "at": i, "status": "paid" if i % 2 else "new"})
        batch.put_item(Item={"user": "b", "at": 1})
    paid = dict(IndexName="by_status", KeyConditionExpression=Key("status").eq("paid"), Limit=2, ScanIndexForward=False)
    one = orders.query(**paid)
    two = orders.query(**paid, ExclusiveStartKey=one["LastEvaluatedKey"])
    out = [[int(i["at"]) for i in one["Items"] + two["Items"]], sorted(one["LastEvaluatedKey"])]
    orders.update_item(Key={"user": "a", "at": 29}, UpdateExpression="REMOVE #s", ExpressionAttributeNames={"#s": "status"})
    out.append(int(orders.query(**paid)["Items"][0]["at"]))
    pages = c.get_paginator("scan").paginate(TableName="orders", PaginationConfig={"PageSize": 12})
    out.append([p["Count"] for p in pages])
    out.append(sum(orders.scan(Segment=s, TotalSegments=3)["Count"] for s in range(3)))
    out.append(orders.query(KeyConditionExpression=Key("user").eq("a"), ReturnConsumedCapacity="TOTAL", ConsistentRead=True)["ConsumedCapacity"]["CapacityUnits"])
    out.append(orders.put_item(Item={"user": "c", "at": 1, "text": "x" * 3000}, ReturnConsumedCapacity="TOTAL")["ConsumedCapacity"]["CapacityUnits"])
    out.append(code(lambda: orders.query(IndexName="by_status", KeyConditionExpression=Key("status").eq("new"), ConsistentRead=True)))
    out.append(code(lambda: orders.query(IndexName="nope", KeyConditionExpression=Key("status").eq("new"))))
    return out
`)
  assert.deepStrictEqual(r, [[29, 27, 25, 23], ['at', 'status', 'user'], 27, [12, 12, 7], 31, 1, 3, 'ValidationException', 'ValidationException'])
})

test('large pages stop at 1 MB and a large BatchGetItem hands keys back', async () => {
  const r = await respond(`${PRELUDE}
    for i in range(45):
        orders.put_item(Item={"user": "a", "at": i, "text": "x" * 390000})
    page = orders.query(KeyConditionExpression=Key("user").eq("a"))
    scan = orders.scan()
    got = db.batch_get_item(RequestItems={"orders": {"Keys": [{"user": "a", "at": i} for i in range(45)]}})
    return [page["Count"], scan["Count"], "LastEvaluatedKey" in page, len(got["Responses"]["orders"]), len(got["UnprocessedKeys"]["orders"]["Keys"])]
`)
  assert.deepStrictEqual(r, [2, 2, true, 43, 2])
})

test('a transaction is all or nothing, says why, and its token is honoured', async () => {
  const r = await respond(`${PRELUDE}
    links.put_item(Item={"id": "a", "n": 1})
    steps = [{"Put": {"TableName": "links", "Item": {"id": {"S": "b"}}}},
             {"Update": {"TableName": "links", "Key": {"id": {"S": "a"}}, "UpdateExpression": "SET n = :t", "ConditionExpression": "n = :z",
                         "ExpressionAttributeValues": {":t": {"N": "5"}, ":z": {"N": "9"}}, "ReturnValuesOnConditionCheckFailure": "ALL_OLD"}}]
    out = []
    try:
        c.transact_write_items(TransactItems=steps)
    except c.exceptions.TransactionCanceledException as e:
        reasons = e.response["CancellationReasons"]
        out.append([[x["Code"] for x in reasons], reasons[1]["Item"]["n"], "[None, ConditionalCheckFailed]" in e.response["Error"]["Message"]])
    out.append("Item" in links.get_item(Key={"id": "b"}))
    put = [{"Put": {"TableName": "links", "Item": {"id": "t", "n": 1}}}]
    db.meta.client.transact_write_items(TransactItems=put, ClientRequestToken="k")
    links.update_item(Key={"id": "t"}, UpdateExpression="ADD n :one", ExpressionAttributeValues={":one": 1})
    db.meta.client.transact_write_items(TransactItems=put, ClientRequestToken="k")
    out.append(int(links.get_item(Key={"id": "t"})["Item"]["n"]))
    out.append(code(lambda: db.meta.client.transact_write_items(TransactItems=[{"Delete": {"TableName": "links", "Key": {"id": "t"}}}], ClientRequestToken="k")))
    out.append(code(lambda: c.transact_write_items(TransactItems=[steps[0], steps[0]])))
    out.append(code(lambda: c.batch_write_item(RequestItems={"links": [{"PutRequest": {"Item": {"id": {"S": "q"}}}}] * 2})))
    out.append(code(lambda: c.put_item(TableName="links", Item={"id": {"S": "q", "N": "1"}})))
    out.append(code(lambda: c.get_item(TableName="nope", Key={"id": {"S": "q"}})))
    try:
        links.put_item(Item={"id": "f", "x": 1.5})
    except TypeError:
        out.append("float")
    return out
`)
  assert.deepStrictEqual(r, [[['None', 'ConditionalCheckFailed'], { N: '1' }, true], false, 2, 'IdempotentParameterMismatchException', 'ValidationException', 'ValidationException', 'ValidationException', 'ResourceNotFoundException', 'float'])
})

test('PartiQL reads and writes the same items, and refuses what it does not read', async () => {
  const r = await respond(`${PRELUDE}
    for at in (1, 2, 3):
        c.execute_statement(Statement="INSERT INTO orders VALUE {'user': 'a', 'at': ?, 'status': 'new', 'tags': <<'x'>>}", Parameters=[{"N": str(at)}])
    out = [code(lambda: c.execute_statement(Statement="INSERT INTO orders VALUE {'user': 'a', 'at': 1}"))]
    out.append(c.execute_statement(Statement='UPDATE orders SET status = ? REMOVE tags WHERE "user" = ? AND at = 2 RETURNING ALL NEW *', Parameters=[{"S": "paid"}, {"S": "a"}])["Items"][0]["status"])
    first = c.execute_statement(Statement="SELECT at FROM orders WHERE user = 'a' AND at >= 2 ORDER BY at DESC", Limit=1)
    second = c.execute_statement(Statement="SELECT at FROM orders WHERE user = 'a' AND at >= 2 ORDER BY at DESC", Limit=1, NextToken=first["NextToken"])
    out.append([first["Items"][0]["at"]["N"], second["Items"][0]["at"]["N"]])
    out.append(len(c.execute_statement(Statement="SELECT * FROM orders.by_status WHERE status = 'new'")["Items"]))
    out.append(len(c.execute_statement(Statement="SELECT * FROM orders WHERE begins_with(status, 'p') OR at = 3")["Items"]))
    for bad in ("SELECT * FROM orders WHERE user IN ['a', 'b']", "SELECT count(*) FROM orders", "UPDATE orders SET status = 'x' WHERE user = 'a'"):
        out.append(code(lambda: c.execute_statement(Statement=bad)))
    return out
`)
  assert.deepStrictEqual(r, ['DuplicateItemException', { S: 'paid' }, ['3', '2'], 2, 2, 'ValidationException', 'ValidationException', 'ValidationException'])
})

test('a stream records changes, also those kv() makes and those time to live makes', async () => {
  const r = await respond(`from katta import kv
from katta.aws import boto3
import time
def handle():
    links, s = kv("links"), boto3.client("dynamodbstreams")
    arn = boto3.client("dynamodb").describe_table(TableName="links")["Table"]["LatestStreamArn"]
    shard = s.describe_stream(StreamArn=arn)["StreamDescription"]["Shards"][0]["ShardId"]
    latest = s.get_shard_iterator(StreamArn=arn, ShardId=shard, ShardIteratorType="LATEST")["ShardIterator"]
    links.put_item(Item={"id": "a", "expires": int(time.time()) + 1})
    links.put_item(Item={"id": "b"})
    links.put_item(Item={"id": "b"})
    links.delete_item(Key={"id": "b"})
    time.sleep(2)
    links.get_item(Key={"id": "a"})
    got = s.get_records(ShardIterator=latest)
    records = got["Records"]
    after = s.get_shard_iterator(StreamArn=arn, ShardId=shard, ShardIteratorType="AFTER_SEQUENCE_NUMBER", SequenceNumber=records[0]["dynamodb"]["SequenceNumber"])["ShardIterator"]
    return [[[x["eventName"], x["dynamodb"]["Keys"]["id"]["S"], sorted(k for k in x["dynamodb"] if k.endswith("Image"))] for x in records],
            records[-1]["userIdentity"]["Type"], len(s.get_records(ShardIterator=after)["Records"]), s.get_records(ShardIterator=got["NextShardIterator"])["Records"]]
`)
  assert.deepStrictEqual(r, [[['INSERT', 'a', ['NewImage']], ['INSERT', 'b', ['NewImage']], ['REMOVE', 'b', ['OldImage']], ['REMOVE', 'a', ['OldImage']]], 'Service', 3, []])
})

// ---- the same state at the same price as the generic client -------------------------------------------------------
async function footprint(code) {
  const { result, trace } = await K.runWorld({ code, parts: parts(), calls: [{ module: 'app', function: 'handle' }, { actions: [{ part: 'store', action: 'snapshot' }] }] })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return { state: result.action_results.map((a) => a.result), calls: trace.hops.map((h) => `${h.part} ${h.operation} ${h.outcome === 'ok'} ${h.end_ms - h.start_ms}`), answer: trace.response }
}

// Why: a facade that stored or priced differently would make a design pass or fail by the client it chose
test('a scenario leaves the same state, calls and times through kv() and through boto3', async () => {
  const scenario = (head, make) => `${head}
def handle():
    t = ${make}
    t.put_item(Item={"user": "a", "at": 1, "n": 1}, ConditionExpression="attribute_not_exists(#at)", ExpressionAttributeNames={"#at": "at"})
    t.put_item(Item={"user": "a", "at": 2, "n": 2})
    try:
        t.put_item(Item={"user": "a", "at": 1}, ConditionExpression="attribute_not_exists(#at)", ExpressionAttributeNames={"#at": "at"})
    except ClientError:
        pass
    t.update_item(Key={"user": "a", "at": 1}, UpdateExpression="ADD n :one", ExpressionAttributeValues={":one": 1})
    t.delete_item(Key={"user": "a", "at": 2})
    rows = t.query(KeyConditionExpression=Key("user").eq("a"), FilterExpression=Attr("n").gt(0))["Items"]
    item = t.get_item(Key={"user": "a", "at": 1})["Item"]
    return [str(item["n"]), len(rows)]
`
  const generic = await footprint(scenario('from katta import kv, ClientError, Key, Attr', 'kv("orders")'))
  const aws = await footprint(scenario('from katta.aws import boto3, ClientError, Key, Attr', 'boto3.resource("dynamodb").Table("orders")'))
  assert.deepStrictEqual(aws, generic)
})

// ---- the check before a run ---------------------------------------------------------------------------------------
const APP = 'from katta.aws import boto3\ndef handle(request):\n    LINE\n    return {"statusCode": 200}\n'
const build = (line, component, arrows = ['store']) => buildDesign({
  canvas: {
    parts: [{ id: 'api', kind: 'server' }, { id: 'store', kind: 'key-value-store', component }],
    arrows: arrows.map((to) => ({ from: 'api', to })),
  },
  files: { 'api.py': APP.replace('LINE', line), 'store.yaml': 'tables:\n  links:\n    partition_key: {name: id, type: S}\n' },
  runtime,
  latency: K.loadLatencyTable(),
})

test('a boto3 call that names a table needs its arrow and an AWS part', async () => {
  const findings = async (...args) => {
    const built = await build(...args)
    return JSON.stringify([...built.errors, ...built.wiringFound])
  }
  for (const line of ['boto3.resource("dynamodb").Table("links").put_item(Item={"id": "a"})',
    'boto3.client("dynamodb").put_item(TableName="arn:aws:dynamodb:us-east-1:000000000000:table/links", Item={"id": {"S": "a"}})',
    'boto3.resource("dynamodb").batch_get_item(RequestItems={"links": {"Keys": [{"id": "a"}]}})',
    'boto3.client("dynamodb").transact_write_items(TransactItems=[{"Delete": {"TableName": "links", "Key": {"id": {"S": "a"}}}}])']) {
    assert.strictEqual(await findings(line, 'aws.dynamodb'), '[]', line)
    assert.match(await findings(line, 'aws.dynamodb', []), /arrow/, line)
    assert.match(await findings(line, 'gcp.firestore'), /AWS libraries work only on AWS parts/, line)
  }
})
