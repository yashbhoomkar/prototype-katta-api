// tests: `katta.aws` SQS: every operation of the official list is there, the client changes the same queue at the same
// price as queue() does, and what only boto3 has (the resource, batches, attributes, FIFO, redrive) behaves as the
// service does. No cloud is called.
const { test, before } = require('node:test')
const assert = require('node:assert')
const K = require('./judge2LldKit')
const { officialList, coverage } = require('./judge2LldCloudKit')
const { buildDesign } = require('../judge2/lld/build/build')

let runtime
before(async () => { runtime = await K.getPythonRuntime() })

const LIST = officialList('aws')
const QUEUES = `queues:
  jobs:
    visibility_timeout_seconds: 30
    dead_letter: {queue: jobs-dead, max_receive_count: 1}
  jobs-dead: {}
  order.fifo:
    type: fifo
    content_based_deduplication: true
`
const parts = () => [K.queuePart('box', QUEUES)]
const ANSWERED = ['sqs.ListQueues']

async function respond(code) {
  const { trace, result } = await K.runWorld({ code, parts: parts() })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return trace.response
}

test('every listed SQS operation exists, takes its parameters, or says where to set it', async () => {
  assert.ok(runtime.evalTrusted('from katta.cloud import aws\nlist(aws.FINISHED)').includes('aws.sqs'))
  coverage(runtime, { cloud: 'aws', library: 'katta.aws', file: 'from katta.aws import boto3', parts: parts(), finished: ['aws.sqs'], elsewhere: ANSWERED, prelude: `
client = names["boto3"].client("sqs")
class ByWireName:
    reverse = {wire: method for method, wire in client.meta.method_to_api_mapping.items()}
    def __getattr__(self, wire):
        return getattr(client, self.reverse[wire], None) if wire in self.reverse else None
def find(service, cls):
    return ByWireName()
def make(service, cls):
    return client
ERROR = names["ClientError"]
` })
})

const PRELUDE = `from katta.aws import boto3, ClientError
import time

def code(call):
    try:
        call()
    except ClientError as e:
        return e.response["Error"]["Code"]
    return "none"

def handle():
    sqs = boto3.client("sqs")
    res = boto3.resource("sqs")
    url = sqs.get_queue_url(QueueName="jobs")["QueueUrl"]
    dead = "arn:aws:sqs:us-east-1:000000000000:jobs-dead"
`

// One line for every operation the client answers
const CALLS = {
  GetQueueUrl: 'assert url.endswith("/000000000000/jobs")',
  SendMessage: 'sent = sqs.send_message(QueueUrl=url, MessageBody="a", MessageAttributes={"k": {"DataType": "String", "StringValue": "v"}}); assert sent["MD5OfMessageBody"] and sent["MD5OfMessageAttributes"]',
  SendMessageBatch: 'assert [e["Id"] for e in sqs.send_message_batch(QueueUrl=url, Entries=[{"Id": "x", "MessageBody": "b"}])["Successful"]] == ["x"]',
  ReceiveMessage: 'got = sqs.receive_message(QueueUrl=url, MaxNumberOfMessages=10, MessageAttributeNames=["All"], AttributeNames=["All"])["Messages"]; assert got[0]["MessageAttributes"]["k"]["StringValue"] == "v" and got[0]["MD5OfMessageAttributes"] == sent["MD5OfMessageAttributes"] and got[0]["Attributes"]["ApproximateReceiveCount"] == "1" and "MessageAttributes" not in got[1]',
  ChangeMessageVisibility: 'sqs.change_message_visibility(QueueUrl=url, ReceiptHandle=got[0]["ReceiptHandle"], VisibilityTimeout=60)',
  ChangeMessageVisibilityBatch: 'assert len(sqs.change_message_visibility_batch(QueueUrl=url, Entries=[{"Id": "1", "ReceiptHandle": got[1]["ReceiptHandle"], "VisibilityTimeout": 60}])["Successful"]) == 1',
  DeleteMessage: 'sqs.delete_message(QueueUrl=url, ReceiptHandle=got[0]["ReceiptHandle"])',
  DeleteMessageBatch: 'd = sqs.delete_message_batch(QueueUrl=url, Entries=[{"Id": "1", "ReceiptHandle": got[1]["ReceiptHandle"]}, {"Id": "2", "ReceiptHandle": "nope"}]); assert [d["Successful"], d["Failed"][0]["Code"]] == [[{"Id": "1"}], "ReceiptHandleIsInvalid"]',
  GetQueueAttributes: 'a = sqs.get_queue_attributes(QueueUrl=url, AttributeNames=["All"])["Attributes"]; assert [a["VisibilityTimeout"], a["ApproximateNumberOfMessages"], "jobs-dead" in a["RedrivePolicy"]] == ["30", "0", True]',
  PurgeQueue: 'sqs.purge_queue(QueueUrl=url); assert code(lambda: sqs.purge_queue(QueueUrl=url)) == "AWS.SimpleQueueService.PurgeQueueInProgress"',
  ListQueues: 'assert [q.url.rsplit("/", 1)[-1] for q in res.queues.all()] == ["jobs", "jobs-dead", "order.fifo"] and len(sqs.list_queues(QueueNamePrefix="jobs", MaxResults=1)["QueueUrls"]) == 1',
  StartMessageMoveTask: 'sqs.send_message(QueueUrl=url, MessageBody="bad"); sqs.receive_message(QueueUrl=url, VisibilityTimeout=1); time.sleep(2); assert "Messages" not in sqs.receive_message(QueueUrl=url); task = sqs.start_message_move_task(SourceArn=dead)["TaskHandle"]',
  ListMessageMoveTasks: 'assert sqs.list_message_move_tasks(SourceArn=dead)["Results"][0]["ApproximateNumberOfMessagesMoved"] == 1 and sqs.receive_message(QueueUrl=url)["Messages"][0]["Body"] == "bad"',
  CancelMessageMoveTask: 'assert code(lambda: sqs.cancel_message_move_task(TaskHandle=task)) == "AWS.SimpleQueueService.UnsupportedOperation"',
}

test('every SQS operation the client answers runs', async () => {
  const listed = LIST['aws.sqs'].operations.filter((o) => o.use === 'run-time').map((o) => o.name)
  const wanted = [...listed, ...ANSWERED].map((n) => n.split('.')[1])
  assert.deepStrictEqual(Object.keys(CALLS).sort(), [...new Set(wanted)].sort())
  await respond(`${PRELUDE}${Object.values(CALLS).map((line) => `    ${line}\n`).join('')}    return "ok"\n`)
})

test('the resource, batch failures, errors, long polling and dead letters', async () => {
  const r = await respond(`${PRELUDE}
    q = res.get_queue_by_name(QueueName="jobs")
    batch = q.send_messages(Entries=[{"Id": "a", "MessageBody": "one"}, {"Id": "b", "MessageBody": "two", "DelaySeconds": 901}])
    out = [[e["Id"] for e in batch["Successful"]], [(e["Id"], e["Code"]) for e in batch["Failed"]]]
    start = time.time()
    m, = q.receive_messages(MaxNumberOfMessages=5, VisibilityTimeout=1)
    out.append([m.body, m.queue_url == q.url, m.message_id == batch["Successful"][0]["MessageId"]])
    time.sleep(2)
    out.append(q.receive_messages())
    out.append(res.Queue(q.url.replace("jobs", "jobs-dead")).receive_messages(AttributeNames=["All"])[0].attributes["DeadLetterQueueSourceArn"].rsplit(":", 1)[-1])
    before = time.time()
    out.append([q.receive_messages(WaitTimeSeconds=3), round(time.time() - before)])
    out.append(q.attributes["QueueArn"].rsplit(":", 1)[-1])
    out.append(code(lambda: sqs.get_queue_url(QueueName="nope")))
    out.append(code(lambda: q.send_messages(Entries=[])))
    out.append(code(lambda: q.send_messages(Entries=[{"Id": "a", "MessageBody": "x"}] * 2)))
    out.append(code(lambda: q.send_message(MessageBody="x", MessageAttributes={"aws.x": {"DataType": "String", "StringValue": "v"}})))
    out.append(code(lambda: sqs.create_queue(QueueName="new")) != "none")
    try:
        sqs.create_queue(QueueName="new")
    except Exception as e:
        out.append("box.yaml" in str(e))
    return out
`)
  assert.deepStrictEqual(r, [['a'], [['b', 'InvalidParameterValue']], ['one', true, true], [], 'jobs', [[], 3], 'jobs', 'AWS.SimpleQueueService.NonExistentQueue', 'AWS.SimpleQueueService.EmptyBatchRequest', 'AWS.SimpleQueueService.BatchEntryIdsNotDistinct', 'InvalidParameterValue', true, true])
})

test('a FIFO queue keeps group order and drops repeats', async () => {
  const r = await respond(`${PRELUDE}
    q = res.get_queue_by_name(QueueName="order.fifo")
    first = q.send_message(MessageBody="1", MessageGroupId="g")
    again = q.send_message(MessageBody="1", MessageGroupId="g")
    q.send_message(MessageBody="2", MessageGroupId="g", MessageDeduplicationId="d2")
    out = [first["MessageId"] == again["MessageId"], int(first["SequenceNumber"]) > 0]
    got = q.receive_messages(AttributeNames=["MessageGroupId", "SequenceNumber", "MessageDeduplicationId"])
    out.append([m.body for m in got])
    out.append(q.receive_messages())
    got[0].delete()
    out.append([m.body for m in q.receive_messages(AttributeNames=["All"])])
    out.append(code(lambda: q.send_message(MessageBody="3")))
    return out
`)
  assert.deepStrictEqual(r, [true, true, ['1'], [], ['2'], 'MissingParameter'])
})

async function footprint(code) {
  const { result, trace } = await K.runWorld({ code, parts: parts(), calls: [{ module: 'app', function: 'handle' }, { actions: [{ part: 'box', action: 'snapshot' }] }] })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return { state: result.action_results.map((a) => a.result), calls: trace.hops.map((h) => `${h.part} ${h.operation} ${h.outcome === 'ok'} ${h.end_ms - h.start_ms}`), answer: trace.response }
}

// Why: a facade that stored or priced differently would make a design pass or fail by the client it chose
test('a scenario leaves the same state, calls and times through queue() and through boto3', async () => {
  const scenario = (head, open, take) => `${head}
def handle():
    q = ${open}
    q.send_message(MessageBody="a")
    q.send_message(MessageBody="b", DelaySeconds=1)
    out = []
    ${take}
    return out
`
  const generic = await footprint(scenario('from katta import queue', 'queue("jobs")', `for m in q.receive_message(MaxNumberOfMessages=10).get("Messages", []):
        out.append(m["Body"])
        q.change_message_visibility(ReceiptHandle=m["ReceiptHandle"], VisibilityTimeout=9)
        q.delete_message(ReceiptHandle=m["ReceiptHandle"])`))
  const aws = await footprint(scenario('from katta.aws import boto3', 'boto3.resource("sqs").Queue("https://sqs.us-east-1.amazonaws.com/000000000000/jobs")', `for m in q.receive_messages(MaxNumberOfMessages=10):
        out.append(m.body)
        m.change_visibility(VisibilityTimeout=9)
        m.delete()`))
  assert.deepStrictEqual(aws, generic)
})

const APP = 'from katta.aws import boto3\ndef handle(request):\n    LINE\n    return {"statusCode": 200}\n'
const build = (line, component, arrows = ['box']) => buildDesign({
  canvas: {
    parts: [{ id: 'api', kind: 'server' }, { id: 'box', kind: 'queue', component }],
    arrows: arrows.map((to) => ({ from: 'api', to })),
  },
  files: { 'api.py': APP.replace('LINE', line), 'box.yaml': 'queues:\n  jobs: {}\n' },
  runtime,
  latency: K.loadLatencyTable(),
})

test('a boto3 call that names a queue needs its arrow and an AWS part', async () => {
  const findings = async (...args) => {
    const built = await build(...args)
    return JSON.stringify([...built.errors, ...built.wiringFound])
  }
  for (const line of ['boto3.client("sqs").send_message(QueueUrl="https://sqs.us-east-1.amazonaws.com/000000000000/jobs", MessageBody="a")',
    'boto3.resource("sqs").get_queue_by_name(QueueName="jobs").send_message(MessageBody="a")',
    'boto3.resource("sqs").Queue("https://sqs.us-east-1.amazonaws.com/000000000000/jobs").send_message(MessageBody="a")',
    'boto3.client("sqs").list_queues()']) {
    assert.strictEqual(await findings(line, 'aws.sqs'), '[]', line)
    assert.match(await findings(line, 'aws.sqs', []), /arrow/, line)
  }
  assert.match(await findings('boto3.client("sqs").get_queue_url(QueueName="jobs")', 'gcp.cloud-tasks'), /AWS libraries work only on AWS parts/)
})
