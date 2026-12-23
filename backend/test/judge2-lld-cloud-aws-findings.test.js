// tests: one regression per review finding on `katta.aws`: listings, Kinesis lag, Lambda's SQS event, SNS raw delivery,
// boto3's Binary, the resource's positional transfers and Attr's size() and attribute_type(). No cloud is called.
const { test, before } = require('node:test')
const assert = require('node:assert')
const K = require('./judge2LldKit')
const { buildDesign } = require('../judge2/lld/build/build')

let runtime
before(async () => { runtime = await K.getPythonRuntime() })

const HEAD = 'from katta.aws import boto3, Attr, Binary\nimport json\nimport time\n'

async function respond(body, parts, opts = {}) {
  const { trace, result } = await K.runWorld({ code: `${HEAD}${body}`, parts, ...opts })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return trace.response
}

// an object named like the folder is a key to start after, not a folder already returned
test('a StartAfter, Marker or page token equal to the prefix does not skip what is under it', async () => {
  const got = await respond(`
def handle():
    s3 = boto3.client("s3")
    for key in ("photos/", "photos/a.jpg", "photos/x/1", "photos/y"):
        s3.put_object(Bucket="media", Key=key, Body=b"1")
    asked = dict(Bucket="media", Prefix="photos/", Delimiter="/")
    keys = lambda r: [c["Key"] for c in r.get("Contents", [])]
    first = s3.list_objects_v2(MaxKeys=1, **asked)
    return [keys(s3.list_objects_v2(StartAfter="photos/", **asked)), keys(s3.list_objects(Marker="photos/", **asked)),
            keys(first), keys(s3.list_objects_v2(ContinuationToken=first["NextContinuationToken"], **asked)),
            keys(s3.list_objects_v2(StartAfter="photos/x/", **asked)),
            [v["Key"] for v in s3.list_object_versions(KeyMarker="photos/", **asked).get("Versions", [])]]
`, [K.blobPart('store', 'buckets:\n  media: {}\n')])
  const after = ['photos/a.jpg', 'photos/y']
  assert.deepStrictEqual(got, [after, after, ['photos/'], after, ['photos/y'], after])
})

// a Limit that stops short of the end says how far behind the reader is
test('get_records reports MillisBehindLatest while records remain', async () => {
  const got = await respond(`
import time
def handle():
    k = boto3.client("kinesis")
    for i in range(3):
        k.put_record(StreamName="clicks", Data=b"x", PartitionKey="u")
        time.sleep(1)
    at = k.get_shard_iterator(StreamName="clicks", ShardId="shardId-000000000000", ShardIteratorType="TRIM_HORIZON")
    one = k.get_records(ShardIterator=at["ShardIterator"], Limit=1)
    rest = k.get_records(ShardIterator=one["NextShardIterator"])
    return [one["MillisBehindLatest"] > 0, rest["MillisBehindLatest"]]
`, [{ ...K.streamPart('hub', 'topics:\n  clicks: {}\n'), component: 'aws.kinesis-data-streams' }])
  assert.deepStrictEqual(got, [true, 0])
})

// what a lambda_handler reads of a message: its attributes and the system ones, as Lambda's event writes them
test("Lambda's SQS event carries message attributes and system attributes", async () => {
  const fn = `
import json
def lambda_handler(event, context):
    r = event["Records"][0]
    a = r["attributes"]
    print(json.dumps([r["messageAttributes"], a["MessageGroupId"], a["ApproximateReceiveCount"], "SentTimestamp" in a]))
`
  const out = await K.runWorld({
    code: `${HEAD}
def handle():
    q = boto3.client("sqs")
    q.send_message(QueueUrl=q.get_queue_url(QueueName="jobs.fifo")["QueueUrl"], MessageBody="b", MessageGroupId="g",
                   MessageDeduplicationId="d", MessageAttributes={"kind": {"DataType": "String", "StringValue": "paid"},
                                                                  "raw": {"DataType": "Binary", "BinaryValue": b"hi"}})
`,
    extraFiles: { 'fn.py': fn },
    parts: [{ name: 'fn', kind: 'function', file: 'fn.py', component: 'aws.lambda', source: { part: 'q', queue: 'jobs.fifo' } },
      { ...K.queuePart('q', 'queues:\n  jobs.fifo:\n    type: fifo\n'), component: 'aws.sqs' }],
    calls: [{ module: 'app', function: 'handle' }, { advance_ms: 120000 }],
  })
  assert.strictEqual(out.trace.error, null, JSON.stringify(out.trace.error))
  const logs = (out.result.deliveries || []).flatMap((d) => d.logs)
  assert.deepStrictEqual(JSON.parse(logs[0]), [{ kind: { stringValue: 'paid', dataType: 'String' },
    raw: { binaryValue: 'aGk=', dataType: 'Binary' } }, 'g', '1', true])
})

// raw message delivery keeps the publish's attributes as the queue message's own
test('SNS to SQS raw delivery carries MessageAttributes', async () => {
  const got = await respond(`
def handle():
    sns, q = boto3.client("sns"), boto3.resource("sqs").get_queue_by_name(QueueName="all")
    arn = "arn:aws:sns:us-east-1:000000000000:news"
    sns.publish(TopicArn=arn, Message="a", MessageAttributes={"kind": {"DataType": "String", "StringValue": "paid"}})
    sns.publish_batch(TopicArn=arn, PublishBatchRequestEntries=[{"Id": "1", "Message": "b", "MessageAttributes": {"raw": {"DataType": "Binary", "BinaryValue": "hi"}}}])
    time.sleep(2)
    got = q.receive_messages(MessageAttributeNames=["All"], MaxNumberOfMessages=10)
    return sorted([m.body, {n: a.get("StringValue") or a["BinaryValue"].decode() for n, a in m.message_attributes.items()}] for m in got)
`, [K.queuePart('box', 'queues:\n  all: {}\n'), K.topicPart('hub', 'topics:\n  news:\n    subscriptions:\n      - to: all\n')])
  assert.deepStrictEqual(got, [['a', { kind: 'paid' }], ['b', { raw: 'hi' }]])
})

// the resource gives bytes as boto3's Binary and takes it back
test('the DynamoDB resource returns and accepts Binary', async () => {
  const got = await respond(`
def handle():
    t = boto3.resource("dynamodb").Table("links")
    t.put_item(Item={"id": "a", "one": Binary(b"xy"), "many": {Binary(b"m")}})
    item = t.get_item(Key={"id": "a"})["Item"]
    t.put_item(Item=item)
    from_module = boto3.dynamodb.types.Binary is Binary
    return [type(item["one"]) is Binary, item["one"].value.decode(), bytes(item["one"]).decode(), item["one"] == b"xy",
            b"m" in item["many"], hash(item["one"]) == hash(b"xy"), from_module]
`, [K.kvPart('store', 'tables:\n  links:\n    partition_key: {name: id, type: S}\n')])
  assert.deepStrictEqual(got, [true, 'xy', 'xy', true, true, true, true])
})

// `"a.txt"` in the resource form is the key, so no bucket of that name is asked for before the run
test('a resource transfer with a positional ExtraArgs is not read as the client form', async () => {
  const code = `from katta.aws import boto3
class File:
    def read(self):
        return b"1"
    def write(self, data):
        pass

extra = {"ContentType": "text/plain"}

def put(bucket, f):
    bucket.upload_fileobj(f, "a.txt", {"ContentType": "text/plain"})
    bucket.download_fileobj("a.txt", f, extra)

def handle(req):
    bucket = boto3.resource("s3").Bucket("images")
    bucket.upload_fileobj(File(), "a.txt", extra)
    bucket.download_fileobj("a.txt", File(), extra)
    bucket.copy({"Bucket": "images", "Key": "a.txt"}, "b.txt", extra)
    put(bucket, File())
    boto3.client("s3").upload_fileobj(File(), "images", "c.txt")
`
  const built = await buildDesign({
    canvas: { parts: [{ id: 'api', kind: 'server' }, { id: 'media', kind: 'object-storage', component: 'aws.s3' }], arrows: [{ from: 'api', to: 'media' }] },
    files: { 'api.py': code, 'media.yaml': 'buckets:\n  images: {}\n' },
    runtime,
    latency: K.loadLatencyTable(),
  })
  assert.deepStrictEqual([...built.errors, ...built.wiringFound], [])
})

// size() and attribute_type() in a filter and a condition, through the resource
test('Attr has size() and attribute_type()', async () => {
  const got = await respond(`
def handle():
    t = boto3.resource("dynamodb").Table("links")
    t.put_item(Item={"id": "a", "tags": ["x", "y"]})
    t.put_item(Item={"id": "b", "tags": "x"})
    found = lambda c: sorted(i["id"] for i in t.scan(FilterExpression=c)["Items"])
    t.put_item(Item={"id": "a", "tags": []}, ConditionExpression=Attr("tags").size().gte(2) & Attr("tags").attribute_type("L"))
    return [found(Attr("tags").size().eq(1)), found(Attr("tags").attribute_type("S")), found(Attr("tags").size().between(0, 0))]
`, [K.kvPart('store', 'tables:\n  links:\n    partition_key: {name: id, type: S}\n')])
  assert.deepStrictEqual(got, [['b'], ['b'], ['a']])
})
