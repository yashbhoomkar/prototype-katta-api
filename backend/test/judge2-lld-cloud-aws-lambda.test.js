// tests: `katta.aws` Lambda and EventBridge: invoke (sync, Event), the events a `lambda_handler` gets from a queue, a
// stream and an event bus, partial batch answers, put_events with failed entries, and the official lists. No cloud is
// called.
const { test, before } = require('node:test')
const assert = require('node:assert')
const K = require('./judge2LldKit')
const { coverage } = require('./judge2LldCloudKit')

let runtime
before(async () => { runtime = await K.getPythonRuntime() })

const QUEUES = 'queues:\n  jobs: {}\n  out: {}\n'
const BUS = `topics:
  default:
    subscriptions:
      - to: fn
        filter: {source: [shop], detail-type: [OrderPlaced]}
      - to: out
  orders:
    subscriptions:
      - to: out
`
const fnPart = (name = 'fn', extra = {}) => ({ name, kind: 'function', file: `${name}.py`, component: 'aws.lambda', ...extra })
const queue = () => ({ ...K.queuePart('q', QUEUES), component: 'aws.sqs' })
const bus = () => ({ ...K.topicPart('hub', BUS), component: 'aws.eventbridge' })
const HEAD = 'from katta.aws import boto3, ClientError\nimport json\nimport time\n'

async function world(fn, app, { parts = [], calls = [{ module: 'app', function: 'handle' }], part = fnPart() } = {}) {
  const out = await K.runWorld({ code: `from katta import queue, stream, topic\n${HEAD}${app}`, extraFiles: { 'fn.py': HEAD + fn }, parts: [part, ...parts], calls })
  assert.ok(out.result.ok, JSON.stringify(out.result.violations))
  assert.strictEqual(out.trace.error, null, JSON.stringify(out.trace.error))
  return { ...out, response: out.trace.response, logs: (out.result.deliveries || []).flatMap((d) => d.logs) }
}

test('every listed Lambda and EventBridge operation exists or says where to set it', async () => {
  coverage(runtime, { cloud: 'aws', library: 'katta.aws', file: 'from katta.aws import boto3', parts: [bus()], finished: ['aws.lambda', 'aws.eventbridge'], prelude: `
clients = {"aws.lambda": names["boto3"].client("lambda"), "aws.eventbridge": names["boto3"].client("events")}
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
})

test('invoke answers as Lambda does: payload, function error, Event and unknown name', async () => {
  const fn = `
def lambda_handler(event, context):
    if event.get("boom"):
        raise ValueError("no")
    print("ran", event.get("n"))
    return {"double": event.get("n", 0) * 2}
`
  const app = `
def handle():
    client = boto3.client("lambda")
    ok = client.invoke(FunctionName="fn", Payload=json.dumps({"n": 2}))
    bad = client.invoke(FunctionName="arn:aws:lambda:us-east-1:000000000000:function:fn", Payload=b'{"boom": 1}')
    later = client.invoke(FunctionName="fn", InvocationType="Event", Payload=json.dumps({"n": 7}))
    try:
        client.invoke(FunctionName="nope")
    except client.exceptions.ResourceNotFoundException:
        missing = True
    return [ok["StatusCode"], json.loads(ok["Payload"].read()), bad["FunctionError"], json.loads(bad["Payload"].read())["errorType"], later["StatusCode"], missing]
`
  const r = await world(fn, app, { calls: [{ module: 'app', function: 'handle' }, { advance_ms: 1000 }] })
  assert.deepStrictEqual(r.response, [200, { double: 4 }, 'Unhandled', 'ValueError', 202, true])
  assert.deepStrictEqual(r.logs.filter((l) => l.startsWith('ran')), ['ran 7'])
})

test('a queue batch returns only the messages named in batchItemFailures', async () => {
  const fn = `
def lambda_handler(event, context):
    for record in event["Records"]:
        print(record["body"], record["attributes"]["ApproximateReceiveCount"])
    return {"batchItemFailures": [{"itemIdentifier": r["messageId"]} for r in event["Records"]
                                  if r["body"] == "bad" and r["attributes"]["ApproximateReceiveCount"] == "1"]}
`
  const app = `
def handle():
    sqs = boto3.client("sqs")
    url = sqs.get_queue_url(QueueName="jobs")["QueueUrl"]
    for body in ("good", "bad"):
        sqs.send_message(QueueUrl=url, MessageBody=body)
`
  const r = await world(fn, app, { parts: [queue()], part: fnPart('fn', { source: { part: 'q', queue: 'jobs' } }), calls: [{ module: 'app', function: 'handle' }, { advance_ms: 120000 }] })
  assert.deepStrictEqual(r.logs.sort(), ['bad 1', 'bad 2', 'good 1'])
})

test('put_events reaches the matching targets with the event, and reports failed entries', async () => {
  const fn = `
def lambda_handler(event, context):
    print(event["source"], event["detail-type"], event["detail"]["id"])
`
  const app = `
def handle():
    r = boto3.client("events").put_events(Entries=[
        {"Source": "shop", "DetailType": "OrderPlaced", "Detail": json.dumps({"id": 1})},
        {"Source": "shop", "DetailType": "Other", "Detail": json.dumps({"id": 2})},
        {"Source": "shop", "DetailType": "OrderPlaced", "Detail": "nope"},
        {"Source": "shop", "DetailType": "x", "Detail": "{}", "EventBusName": "none"}])
    time.sleep(1)
    got = queue("out").receive_message(MaxNumberOfMessages=10)["Messages"]
    return [r["FailedEntryCount"], [e.get("ErrorCode", "ok") for e in r["Entries"]], sorted(json.loads(m["Body"])["detail"]["id"] for m in got)]
`
  const r = await world(fn, app, { parts: [bus(), queue()], calls: [{ module: 'app', function: 'handle' }, { advance_ms: 2000 }] })
  assert.deepStrictEqual(r.response, [2, ['ok', 'ok', 'MalformedDetail', 'ResourceNotFoundException'], [1, 2]])
  assert.deepStrictEqual(r.logs, ['shop OrderPlaced 1'])
})

test('a stream arrow feeds the handler Kinesis records, and a failed one runs again with those after it', async () => {
  const fn = `
import base64
failed = []
def lambda_handler(event, context):
    values = [base64.b64decode(r["kinesis"]["data"]).decode() for r in event["Records"]]
    print(values, event["Records"][0]["kinesis"]["partitionKey"])
    if "b" in values and not failed:
        failed.append(1)
        return {"batchItemFailures": [{"itemIdentifier": event["Records"][1]["kinesis"]["sequenceNumber"]}]}
`
  const app = `
def handle():
    for value in ("a", "b", "c"):
        stream("clicks").send("k", value)
`
  const hub = { ...K.streamPart('hub', 'topics:\n  clicks: {}\n'), component: 'aws.kinesis-data-streams' }
  const r = await world(fn, app, { parts: [hub], part: fnPart('fn', { source: 'hub' }), calls: [{ module: 'app', function: 'handle' }, { advance_ms: 10000 }] })
  assert.deepStrictEqual(r.logs, ["['a'] k", "['b', 'c'] k", "['c'] k"])
})
