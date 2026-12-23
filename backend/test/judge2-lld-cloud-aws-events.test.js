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
function listed(finished, clients, parts) {
  coverage(runtime, { cloud: 'aws', library: 'katta.aws', file: 'from katta.aws import boto3', parts, finished, prelude: `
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

test('schedules of the file are read, disabled, enabled and deleted; creating one is refused', async () => {
  const r = await respond(`
def handle():
    s = boto3.client("scheduler")
    one = s.get_schedule(Name="nightly")
    s.update_schedule(Name="nightly", ScheduleExpression=one["ScheduleExpression"], Target=one["Target"], FlexibleTimeWindow={"Mode": "OFF"}, State="DISABLED")
    state = s.get_schedule(Name="nightly")["State"]
    s.delete_schedule(Name="often")
    try:
        s.create_schedule(Name="x", ScheduleExpression="rate(1 minute)", Target={"Arn": "a", "RoleArn": "r"}, FlexibleTimeWindow={"Mode": "OFF"})
    except ClientError as e:
        refused = ".yaml" in str(e)
    try:
        s.get_schedule(Name="often")
    except s.exceptions.ResourceNotFoundException:
        gone = True
    return [one["ScheduleExpression"], json.loads(one["Target"]["Input"]), state, [x["Name"] for x in s.list_schedules()["Schedules"]], refused, gone]
`, [scheduler(), sink()])
  assert.deepStrictEqual(r, ['cron(0 3 * * ? *)', { job: 'a' }, 'DISABLED', ['nightly'], true, true])
})
