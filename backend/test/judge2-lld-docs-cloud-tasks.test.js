// tests: Google has no emulator of Cloud Tasks, so its documentation decides (42-COMPONENT-ALGORITHMS.md section C).
// Sources: docs.cloud.google.com/tasks/docs/reference/rest/v2/projects.locations.queues.tasks/create (de-duplication
// by name, schedule time) and docs.cloud.google.com/tasks/docs/quotas (task size 1 MB, 30 days ahead).
const { test, before } = require('node:test')
const assert = require('node:assert')
const K = require('./judge2LldKit')

before(async () => { await K.getPythonRuntime() })

const CODE = `from katta.gcp import tasks_v2, exceptions, timestamp_pb2
from datetime import datetime, timedelta, timezone
client = tasks_v2.CloudTasksClient()
parent = client.queue_path("p", "us-central1", "emails")

def code(**kw):
    body = kw.pop("body", b"a")
    task = tasks_v2.Task(http_request=tasks_v2.HttpRequest(url="https://sink/run", body=body), **kw)
    try:
        client.create_task(parent=parent, task=task)
    except exceptions.GoogleAPICallError as e:
        return type(e).__name__
    return "made"

def later(days):
    at = timestamp_pb2.Timestamp()
    at.FromDatetime(datetime.now(timezone.utc) + timedelta(days=days))
    return at

def handle():
    name = client.task_path("p", "us-central1", "emails", "once")
    out = [code(name=name), code(name=name)]
    client.delete_task(name=name)
    out.append(code(name=name))
    out += [code(body=b"x" * 1100000), code(schedule_time=later(31)), code(schedule_time=later(29))]
    return out
`

test('a task name is taken once, even after deletion; size and schedule limits hold', async () => {
  const parts = [K.queuePart('jobs', 'queues:\n  emails: {}\n'), { name: 'sink', kind: 'server', file: 'sink.py' }]
  const SINK = 'from katta import APIRouter\nrouter = APIRouter()\n'
  const { trace, result } = await K.runWorld({ code: CODE, parts, extraFiles: { 'sink.py': SINK } })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  assert.deepStrictEqual(trace.response, ['made', 'AlreadyExists', 'AlreadyExists', 'InvalidArgument', 'InvalidArgument', 'made'])
})
