// tests: `katta.aws` EventBridge Scheduler (and the Kinesis and CloudFront clients): the official lists, and what each
// answers over its simulator. No cloud is called.
const { test, before } = require('node:test')
const assert = require('node:assert')
const K = require('./judge2LldKit')
const { coverage } = require('./judge2LldCloudKit')

let runtime
before(async () => { runtime = await K.getPythonRuntime() })

const SCHEDULES = 'schedules:\n  nightly:\n    cron: "0 3 * * *"\n    target: sink\n    payload: {job: a}\n  often:\n    every: 5 minutes\n    target: sink\n'
const scheduler = () => ({ ...K.kvPart('tick', SCHEDULES), kind: 'scheduler', component: 'aws.eventbridge-scheduler' })
const sink = () => K.queuePart('sink', 'queues:\n  sink: {}\n')

// One client per listed service, addressed by the wire name of each operation
function listed(finished, clients, parts, elsewhere = []) {
  coverage(runtime, { cloud: 'aws', library: 'katta.aws', file: 'from katta.aws import boto3', parts, finished, elsewhere, prelude: `
clients = {${Object.entries(clients).map(([id, name]) => `"${id}": names["boto3"].client("${name}")`).join(', ')}}
class ByWireName:
    def __init__(self, client):
        self.client, self.reverse = client, {wire: m for m, wire in client.meta.method_to_api_mapping.items()}
    def __getattr__(self, wire):
        return getattr(self.client, self.reverse[wire], None) if wire in self.reverse else None
def find(service, cls):
    return ByWireName(clients[service])
def make(service, cls):
    return clients[service]
ERROR = names["ClientError"]
` })
}

async function respond(code, parts) {
  const { trace, result } = await K.runWorld({ code: `from katta.aws import boto3, ClientError\nimport json\n${code}`, parts })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return trace.response
}

test('every listed EventBridge Scheduler operation exists or says where to set it', async () => {
  listed(['aws.eventbridge-scheduler'], { 'aws.eventbridge-scheduler': 'scheduler' }, [scheduler(), sink()])
})

test('schedules of the file are read, disabled, enabled and deleted; a new one is made from code', async () => {
  const r = await respond(`
def handle():
    s = boto3.client("scheduler")
    one = s.get_schedule(Name="nightly")
    s.update_schedule(Name="nightly", ScheduleExpression=one["ScheduleExpression"], Target=one["Target"], FlexibleTimeWindow={"Mode": "OFF"}, State="DISABLED")
    state = s.get_schedule(Name="nightly")["State"]
    s.delete_schedule(Name="often")
    s.create_schedule(Name="x", ScheduleExpression="rate(1 minute)", Target={"Arn": "arn:aws:sqs:us-east-1:0:sink", "RoleArn": "r"}, FlexibleTimeWindow={"Mode": "OFF"})
    made = s.get_schedule(Name="x")["ScheduleExpression"]
    s.delete_schedule(Name="x")
    try:
        s.get_schedule(Name="often")
    except s.exceptions.ResourceNotFoundException:
        gone = True
    return [one["ScheduleExpression"], json.loads(one["Target"]["Input"]), state, [x["Name"] for x in s.list_schedules()["Schedules"]], made, gone]
`, [scheduler(), sink()])
  assert.deepStrictEqual(r, ['cron(0 3 * * ? *)', { job: 'a' }, 'DISABLED', ['nightly'], 'rate(1 minute)', true])
})

const STREAM = 'topics:\n  clicks: {}\n'
const stream = () => ({ ...K.streamPart('hub', STREAM, 2), component: 'aws.kinesis-data-streams' })

test('every listed Kinesis operation exists or says where to set it', async () => {
  listed(['aws.kinesis-data-streams'], { 'aws.kinesis-data-streams': 'kinesis' }, [stream()], ['kinesis.DescribeStream', 'kinesis.ListStreams'])
})

test('records put with boto3 are read back from the shard their key is on, by iterator', async () => {
  const r = await respond(`import time
def handle():
    k = boto3.client("kinesis")
    one = k.put_record(StreamName="clicks", Data=b"a", PartitionKey="u1")
    many = k.put_records(StreamName="clicks", Records=[{"Data": "b", "PartitionKey": "u1"}])
    try:
        k.put_records(StreamName="clicks", Records=[{"Data": b"x" * 2000000, "PartitionKey": "u1"}])
    except ClientError as e:
        refused = e.response["Error"]["Code"]
    time.sleep(1)
    it = k.get_shard_iterator(StreamName="clicks", ShardId=one["ShardId"], ShardIteratorType="TRIM_HORIZON")["ShardIterator"]
    got = k.get_records(ShardIterator=it, Limit=1)
    more = k.get_records(ShardIterator=got["NextShardIterator"])
    after = k.get_shard_iterator(StreamName="clicks", ShardId=one["ShardId"], ShardIteratorType="AFTER_SEQUENCE_NUMBER", StartingSequenceNumber=one["SequenceNumber"])
    latest = k.get_shard_iterator(StreamName="clicks", ShardId=one["ShardId"], ShardIteratorType="LATEST")
    try:
        k.put_record(StreamName="nope", Data=b"", PartitionKey="a")
    except k.exceptions.ResourceNotFoundException:
        missing = True
    return [many["FailedRecordCount"], [x["Data"].decode() for x in got["Records"] + more["Records"]], got["Records"][0]["PartitionKey"],
            [x["Data"].decode() for x in k.get_records(ShardIterator=after["ShardIterator"])["Records"]],
            k.get_records(ShardIterator=latest["ShardIterator"])["Records"], k.describe_stream_summary(StreamName="clicks")["StreamDescriptionSummary"]["OpenShardCount"], missing, refused]
`, [stream()])
  assert.deepStrictEqual(r, [0, ['a', 'b'], 'u1', ['b'], [], 2, true, 'ValidationException'])
})

// Why: a facade that delivered or priced differently would make a design pass or fail by the client it chose
test('put_record leaves the same records, calls and times as stream().send()', async () => {
  const footprint = async (code) => {
    const { result, trace } = await K.runWorld({ code, parts: [stream()], calls: [{ module: 'app', function: 'handle' }, { actions: [{ part: 'hub', action: 'snapshot' }] }] })
    assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
    return { state: result.action_results.map((a) => a.result), calls: trace.hops.map((h) => `${h.part} ${h.operation} ${h.end_ms - h.start_ms}`) }
  }
  const generic = await footprint('from katta import stream\ndef handle():\n    stream("clicks").send("u1", "a")\n')
  const aws = await footprint('from katta.aws import boto3\ndef handle():\n    boto3.client("kinesis").put_record(StreamName="clicks", Data="a", PartitionKey="u1")\n')
  assert.deepStrictEqual(aws, generic)
})

const cdn = () => ({ ...K.kvPart('edge', 'cdn:\n  origin: web\n  behaviors:\n    - path: "/*"\n      cache: true\n'), kind: 'cdn', component: 'aws.cloudfront', arrows: ['web'] })
const web = () => ({ name: 'web', kind: 'server', file: 'web.py', copies: 1 })
const WEB = 'from katta import APIRouter\nrouter = APIRouter()\n@router.get("/a")\ndef a():\n    return {"v": 1}\n'

test('every listed CloudFront operation exists or says where to set it', async () => {
  listed(['aws.cloudfront'], { 'aws.cloudfront': 'cloudfront' }, [], ['cloudfront.GetInvalidation', 'cloudfront.ListInvalidations'])
})

test('an invalidation drops what the edge holds, once per caller reference', async () => {
  const code = `from katta import http
from katta.aws import boto3
def handle():
    edge, cf = http("edge"), boto3.client("cloudfront")
    hits = [edge.get("/a").headers["x-cache"]]
    hits.append(edge.get("/a").headers["x-cache"])
    made = cf.create_invalidation(DistributionId="edge", InvalidationBatch={"Paths": {"Quantity": 1, "Items": ["/*"]}, "CallerReference": "r1"})
    again = cf.create_invalidation(DistributionId="edge", InvalidationBatch={"Paths": {"Quantity": 1, "Items": ["/*"]}, "CallerReference": "r1"})
    cf.get_waiter("invalidation_completed").wait(DistributionId="edge", Id=made["Invalidation"]["Id"])
    hits.append(edge.get("/a").headers["x-cache"])
    return [hits, made["Invalidation"]["Id"] == again["Invalidation"]["Id"], cf.list_invalidations(DistributionId="edge")["InvalidationList"]["Quantity"]]
`
  const { trace, result } = await K.runWorld({ code, parts: [cdn(), web()], extraFiles: { 'web.py': WEB } })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  assert.deepStrictEqual(trace.response, [['MISS', 'HIT', 'MISS'], true, 1])
})
