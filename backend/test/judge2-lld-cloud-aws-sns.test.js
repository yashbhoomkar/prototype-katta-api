// tests: `katta.aws` SNS: every operation of the official list is there or says why not, publish() delivers at the same
// price as topic(), and batches, filters, FIFO and the reads behave as the service does. No cloud is called.
const { test, before } = require('node:test')
const assert = require('node:assert')
const K = require('./judge2LldKit')
const { officialList, coverage } = require('./judge2LldCloudKit')
const { buildDesign } = require('../judge2/lld/build/build')

let runtime
before(async () => { runtime = await K.getPythonRuntime() })

const LIST = officialList('aws')
const TOPICS = `topics:
  news:
    subscriptions:
      - to: all
      - to: paid
        filter: {kind: [paid]}
  order.fifo:
    type: fifo
    subscriptions:
      - to: seq.fifo
`
const QUEUES = `queues:
  all: {}
  paid: {}
  seq.fifo:
    type: fifo
`
const parts = () => [K.queuePart('box', QUEUES), K.topicPart('hub', TOPICS)]
const ANSWERED = ['sns.ListTopics']
// subscriptions are declared in the file; mobile push and SMS are not simulated
const REFUSED = ['sns.Subscribe', 'sns.Unsubscribe', 'sns.ConfirmSubscription', 'sns.CheckIfPhoneNumberIsOptedOut',
  'sns.CreatePlatformEndpoint', 'sns.DeleteEndpoint', 'sns.GetEndpointAttributes',
  'sns.ListEndpointsByPlatformApplication', 'sns.ListPhoneNumbersOptedOut']

async function respond(code) {
  const { trace, result } = await K.runWorld({ code, parts: parts() })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return trace.response
}

test('every listed SNS operation exists, takes its parameters, or says where to set it', async () => {
  assert.ok(runtime.evalTrusted('from katta.cloud import aws\nlist(aws.FINISHED)').includes('aws.sns'))
  coverage(runtime, { cloud: 'aws', library: 'katta.aws', file: 'from katta.aws import boto3', parts: parts(), finished: ['aws.sns'], elsewhere: ANSWERED, prelude: `
client = names["boto3"].client("sns")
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

const PRELUDE = `from katta import queue
from katta.aws import boto3, ClientError
import time

def code(call):
    try:
        call()
    except ClientError as e:
        return e.response["Error"]["Code"]
    return "none"

def bodies(name):
    return sorted(m["Body"] for m in queue(name).receive_message(MaxNumberOfMessages=10).get("Messages", []))

def handle():
    sns = boto3.client("sns")
    res = boto3.resource("sns")
    arn = "arn:aws:sns:us-east-1:000000000000:news"
    fifo = "arn:aws:sns:us-east-1:000000000000:order.fifo"
`

const CALLS = {
  Publish: 'assert sns.publish(TopicArn=arn, Message="a")["MessageId"]',
  PublishBatch: 'r = sns.publish_batch(TopicArn=arn, PublishBatchRequestEntries=[{"Id": "1", "Message": "b", "MessageAttributes": {"kind": {"DataType": "String", "StringValue": "paid"}}}, {"Id": "2", "Message": ""}]); assert [[e["Id"] for e in r["Successful"]], [e["Id"] for e in r["Failed"]]] == [["1"], ["2"]]',
  GetTopicAttributes: 'assert res.Topic(arn).attributes["SubscriptionsConfirmed"] == "2"',
  ListTopics: 'assert [t.arn for t in res.topics.all()] == [arn, fifo]',
  ListSubscriptions: 'assert [s["Protocol"] for s in sns.list_subscriptions()["Subscriptions"]] == ["sqs"] * 3',
  ListSubscriptionsByTopic: 'subs = list(res.Topic(arn).subscriptions.all()); assert len(subs) == 2',
  GetSubscriptionAttributes: 'assert "paid" in subs[1].attributes["FilterPolicy"] and "FilterPolicy" not in subs[0].attributes',
}

test('every SNS operation the client answers runs, and the others say why not', async () => {
  const listed = LIST['aws.sns'].operations.filter((o) => o.use === 'run-time').map((o) => o.name)
  const wanted = [...listed, ...ANSWERED].filter((n) => !REFUSED.includes(n)).map((n) => n.split('.')[1])
  assert.deepStrictEqual(Object.keys(CALLS).sort(), [...new Set(wanted)].sort())
  const r = await respond(`${PRELUDE}${Object.values(CALLS).map((line) => `    ${line}\n`).join('')}    time.sleep(1)
    out = [bodies("all"), bodies("paid")]
    try:
        sns.subscribe(TopicArn=arn, Protocol="sqs")
    except Exception as e:
        out.append("hub.yaml" in str(e))
    out.append(code(lambda: sns.publish(TopicArn=arn + "x", Message="a")))
    out.append(code(lambda: sns.publish(PhoneNumber="+1", Message="a")))
    out.append(code(lambda: sns.publish_batch(TopicArn=arn, PublishBatchRequestEntries=[])))
    out.append(code(lambda: sns.publish_batch(TopicArn=arn, PublishBatchRequestEntries=[{"Id": "a", "Message": "m"}] * 2)))
    return out
`)
  assert.deepStrictEqual(r, [['a', 'b'], ['b'], true, 'NotFound', 'InvalidParameter', 'EmptyBatchRequest', 'BatchEntryIdsNotDistinct'])
})

test('a FIFO topic needs a group and drops a repeated id', async () => {
  const r = await respond(`${PRELUDE}
    t = res.Topic(fifo)
    one = t.publish(Message="1", MessageGroupId="g", MessageDeduplicationId="d")
    two = t.publish(Message="1", MessageGroupId="g", MessageDeduplicationId="d")
    time.sleep(1)
    return [one["MessageId"] == two["MessageId"], "SequenceNumber" in one, bodies("seq.fifo"), code(lambda: t.publish(Message="2"))]
`)
  assert.deepStrictEqual(r, [true, true, ['1'], 'InvalidParameter'])
})

async function footprint(code) {
  const { result, trace } = await K.runWorld({ code, parts: parts(), calls: [{ module: 'app', function: 'handle' }, { actions: [{ part: 'hub', action: 'snapshot' }, { part: 'box', action: 'snapshot' }] }] })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return { state: result.action_results.map((a) => a.result), calls: trace.hops.map((h) => `${h.part} ${h.operation} ${h.outcome === 'ok'} ${h.end_ms - h.start_ms}`), answer: trace.response }
}

// Why: a facade that delivered or priced differently would make a design pass or fail by the client it chose
test('publishing leaves the same state, calls and times through topic() and through boto3', async () => {
  const scenario = (head, make, more) => `${head}
def handle():
    t = ${make}
    t.publish(${more}Message="a")
    t.publish(${more}Message="b", Subject="s", MessageAttributes={"kind": {"DataType": "String", "StringValue": "paid"}})
    return "ok"
`
  const generic = await footprint(scenario('from katta import topic', 'topic("news")', ''))
  const aws = await footprint(scenario('from katta.aws import boto3', 'boto3.client("sns")', 'TopicArn="arn:aws:sns:us-east-1:000000000000:news", '))
  assert.deepStrictEqual(aws, generic)
})

const APP = 'from katta.aws import boto3\ndef handle(request):\n    LINE\n    return {"statusCode": 200}\n'
const build = (line, component, arrows = ['hub']) => buildDesign({
  canvas: {
    parts: [{ id: 'api', kind: 'server' }, { id: 'hub', kind: 'pubsub', component }],
    arrows: arrows.map((to) => ({ from: 'api', to })),
  },
  files: { 'api.py': APP.replace('LINE', line), 'hub.yaml': 'topics:\n  news: {}\n' },
  runtime,
  latency: K.loadLatencyTable(),
})

test('a boto3 call that names a topic needs its arrow and an AWS part', async () => {
  const findings = async (...args) => {
    const built = await build(...args)
    return JSON.stringify([...built.errors, ...built.wiringFound])
  }
  for (const line of ['boto3.client("sns").publish(TopicArn="arn:aws:sns:us-east-1:000000000000:news", Message="a")',
    'boto3.resource("sns").Topic("arn:aws:sns:us-east-1:000000000000:news").publish(Message="a")',
    'boto3.client("sns").list_topics()']) {
    assert.strictEqual(await findings(line, 'aws.sns'), '[]', line)
    assert.match(await findings(line, 'aws.sns', []), /arrow/, line)
  }
  assert.match(await findings('boto3.client("sns").publish(TopicArn="arn:aws:sns:us-east-1:000000000000:news", Message="a")', 'gcp.pubsub'), /AWS libraries work only on AWS parts/)
})
