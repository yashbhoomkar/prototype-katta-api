// tests: Amazon SNS and EventBridge have no official local version, so their documentation decides (42-COMPONENT-
// ALGORITHMS.md section C). Each line is a limit or an error a design turns on, run as a reader's handler would.
// Sources: docs.aws.amazon.com/sns/latest/api/API_Publish.html and API_PublishBatch.html;
// docs.aws.amazon.com/eventbridge/latest/APIReference/API_PutEvents.html and userguide/eb-putevents.html.
const { test, before } = require('node:test')
const assert = require('node:assert')
const K = require('./judge2LldKit')

before(async () => { await K.getPythonRuntime() })

const TOPICS = `topics:
  orders:
    subscriptions:
      - to: q
  pay.fifo:
    type: fifo
    subscriptions: []
  bus:
    subscriptions:
      - to: q
        filter: {source: shop, detail-type: paid}
`

const HEAD = `from katta.aws import boto3, ClientError
sns = boto3.client("sns")
events = boto3.client("events")
ARN = "arn:aws:sns:us-east-1:000000000000:"

def code(call):
    try:
        out = call()
    except ClientError as e:
        return e.response["Error"]["Code"]
    if out.get("Entries"):
        return [out["FailedEntryCount"], out["Entries"][0].get("ErrorCode")]
    return out.get("FailedEntryCount")

def entry(**changed):
    return {"Source": "shop", "DetailType": "paid", "Detail": "{}", "EventBusName": "bus", **changed}
`

async function answers(calls) {
  const source = `${HEAD}\ndef handle():\n    return [${calls.map((c) => `code(lambda: ${c})`).join(', ')}]\n`
  const parts = [K.topicPart('news', TOPICS), K.queuePart('q', 'queues:\n  q: {}\n')]
  const { trace, result } = await K.runWorld({ code: source, parts })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return trace.response
}

test('SNS refuses what its API reference says it refuses', async () => {
  assert.deepStrictEqual(await answers([
    'sns.publish(TopicArn=ARN + "orders", Message="x" * 262145)', // 256 KiB a message
    'sns.publish(TopicArn=ARN + "none", Message="a")',
    'sns.publish(TopicArn=ARN + "pay.fifo", Message="a")', // a FIFO topic needs MessageGroupId
    'sns.publish_batch(TopicArn=ARN + "orders", PublishBatchRequestEntries=[{"Id": str(i), "Message": "a"} for i in range(11)])',
    'sns.publish_batch(TopicArn=ARN + "orders", PublishBatchRequestEntries=[{"Id": "1", "Message": "a"}] * 2)',
  ]), ['InvalidParameter', 'NotFound', 'InvalidParameter', 'TooManyEntriesInBatchRequest', 'BatchEntryIdsNotDistinct'])
})

test('PutEvents refuses a whole request or single entries, as documented', async () => {
  assert.deepStrictEqual(await answers([
    'events.put_events(Entries=[entry()] * 11)', // 10 entries a request
    'events.put_events(Entries=[entry(Detail="not json")])', // an entry fails, the call does not
    'events.put_events(Entries=[entry(Detail="[1]")])',
    'events.put_events(Entries=[{"Source": "shop", "Detail": "{}", "EventBusName": "bus"}])',
    'events.put_events(Entries=[entry(DetailType="other")])', // no rule matches: accepted all the same
  ]), ['ValidationException', [1, 'MalformedDetail'], [1, 'MalformedDetail'], [1, 'InvalidArgument'], [0, null]])
})
