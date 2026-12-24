// tests: `katta.gcp` Cloud Tasks and Cloud Scheduler (plan section 13): the official lists' operations, tasks pushed to
// a server at their time and rate, names that block duplicates, retries, and jobs read, paused and run. No cloud.
const { test, before } = require('node:test')
const assert = require('node:assert')
const K = require('./judge2LldKit')
const { officialList, coverage } = require('./judge2LldCloudKit')
const { buildDesign } = require('../judge2/lld/build/build')

let runtime
before(async () => { runtime = await K.getPythonRuntime() })

const QUEUES = 'queues:\n  emails: {}\n  slow:\n    max_dispatches_per_second: 1\n  flaky:\n    max_attempts: 3\n    min_backoff_seconds: 2\n'
const TABLES = 'tables:\n  seen:\n    partition_key: {name: id, type: S}\n'
// Why a server that records what it gets: the test reads what each task carried and when
const SINK = `from katta import APIRouter, Request, Response, kv
import time

router = APIRouter()


@router.post("/run")
def run(request: Request):
    body = request.body.decode()
    table = kv("seen")
    item = table.get_item(Key={"id": body}).get("Item", {"n": 0})
    table.put_item(Item={"id": body, "n": item["n"] + 1, "at": int(time.time()), "queue": request.headers.get("x-cloudtasks-queuename", ""),
                         "retry": request.headers.get("x-cloudtasks-taskretrycount", "")})
    if body.startswith("fail"):
        return Response("no", 500)
    return {"ok": True}
`
const parts = () => [K.queuePart('jobs', QUEUES), { name: 'sink', kind: 'server', file: 'sink.py' }, K.kvPart('store', TABLES), K.kvPart('clock', TABLES.replace('seen', 'unused')),
  { name: 'cron', kind: 'scheduler', file: 'cron.yaml', config: SCHEDULE_CONFIG, lines: {} },
  K.topicPart('events', 'topics:\n  events:\n    subscriptions:\n      - pull: watch\n')]
const SCHEDULE_CONFIG = { schedules: { nightly: { cron: '0 2 * * *', target: 'events', payload: { job: 'night' } } } }

async function run(code, calls = [], opts = {}) {
  const { result, trace, traces } = await K.runWorld({
    code, parts: parts().filter((p) => p.name !== 'cron' && p.name !== 'events'), extraFiles: { 'sink.py': SINK },
    calls: [{ module: 'app', function: 'handle' }, ...calls, { actions: [{ part: 'store', action: 'snapshot' }] }],
  })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  const rows = result.action_results.at(-1).result.tables.seen
  return { response: trace.response, seen: Object.fromEntries(rows.map((r) => [r.id, r])), traces }
}

const PRELUDE = `from katta.gcp import tasks_v2, exceptions, timestamp_pb2, duration_pb2
from datetime import datetime, timedelta, timezone

def refused(cls, fn):
    try:
        fn()
    except cls as e:
        return e
    raise AssertionError("not refused")

def handle():
    client = tasks_v2.CloudTasksClient()
    parent = client.queue_path("p", "us-central1", "emails")

    def task(body, **more):
        return tasks_v2.Task(http_request=tasks_v2.HttpRequest(http_method=tasks_v2.HttpMethod.POST, url="https://sink/run", body=body.encode()), **more)
`

const CALLS = {
  'CloudTasksClient.create_task': 'made = client.create_task(parent=parent, task=task("a")); assert made.name.startswith(parent + "/tasks/") and made.schedule_time.year == 2026 and made.http_request.body == b""',
  'CloudTasksClient.get_task': 'got = client.get_task(request={"name": made.name, "response_view": tasks_v2.Task.View.FULL}); assert got.http_request.body == b"a" and got.http_request.url == "https://sink/run"',
  'CloudTasksClient.batch_create_tasks': 'batch = client.batch_create_tasks(parent=parent, requests=[{"task": task("b")}, {"task": task("c", name=client.task_path("p", "us-central1", "emails", "c"))}]).result(); assert len(batch.tasks) == 2',
  'CloudTasksClient.list_tasks': 'assert len(list(client.list_tasks(parent=parent))) == 3 and len(client.list_tasks(request={"parent": parent, "page_size": 2}).tasks) == 2',
  'CloudTasksClient.delete_task': 'client.delete_task(name=made.name); refused(exceptions.NotFound, lambda: client.get_task(name=made.name))',
  'CloudTasksClient.batch_delete_tasks': 'client.batch_delete_tasks(parent=parent, names=[batch.tasks[0].name]).result()',
  'CloudTasksClient.run_task': 'later = client.create_task(request={"parent": parent, "task": task("d", schedule_time=datetime(2026, 1, 2, tzinfo=timezone.utc))}); assert client.run_task(name=later.name).schedule_time.day == 1',
}

// Why: the official lists are what finished services must offer
test('every listed Cloud Tasks and Scheduler operation exists, takes its parameters, or says where to set it', async () => {
  coverage(runtime, { cloud: 'gcp', library: 'katta.gcp', file: 'from katta.gcp import tasks_v2', parts: parts(), finished: ['gcp.cloud-tasks', 'gcp.cloud-scheduler'], prelude: `
modules = {"gcp.cloud-tasks": names["tasks_v2"], "gcp.cloud-scheduler": names["scheduler_v1"]}
def find(service, cls):
    return getattr(modules[service], cls)
def make(service, cls):
    return getattr(modules[service], cls)()
ERROR = names["exceptions"].GoogleAPICallError
` })
})

// Why: the signature check cannot see a method that crashes
test('every run-time Cloud Tasks operation runs, and the tasks left are sent', async () => {
  const wanted = officialList('gcp')['gcp.cloud-tasks'].operations.filter((o) => o.use === 'run-time').map((o) => o.name)
  assert.deepStrictEqual(Object.keys(CALLS).sort(), wanted.sort())
  const { seen } = await run(`${PRELUDE}${Object.values(CALLS).map((line) => `    ${line}\n`).join('')}    return "ok"\n`, [{ advance_ms: 2000 }])
  assert.deepStrictEqual(Object.keys(seen).sort(), ['c', 'd'])
  assert.strictEqual(seen.c.queue, 'emails')
})

// Why: the reasons a design picks Cloud Tasks over a topic
test('schedule_time, a dispatch rate, retries with backoff, duplicate names', async () => {
  const code = `${PRELUDE}    soon = timestamp_pb2.Timestamp()
    soon.FromDatetime(datetime.now(timezone.utc) + timedelta(seconds=60))
    client.create_task(parent=parent, task=task("delayed", schedule_time=soon))
    slow = client.queue_path("p", "us-central1", "slow")
    for i in range(4):
        client.create_task(parent=slow, task=task("slow" + str(i)))
    client.create_task(parent=client.queue_path("p", "us-central1", "flaky"), task=task("fail"))
    name = client.task_path("p", "us-central1", "emails", "once")
    client.create_task(parent=parent, task=task("once", name=name))
    refused(exceptions.AlreadyExists, lambda: client.create_task(parent=parent, task=task("once", name=name)))
    client.delete_task(name=name)
    refused(exceptions.AlreadyExists, lambda: client.create_task(parent=parent, task=task("once", name=name)))
    refused(exceptions.InvalidArgument, lambda: client.create_task(parent=parent, task={"http_request": {"url": "https://nowhere.example/x"}}))
    refused(exceptions.NotFound, lambda: client.create_task(parent=client.queue_path("p", "l", "nope"), task=task("x")))
    return "ok"
`
  const { seen } = await run(code, [{ advance_ms: 120000 }])
  const start = seen.slow0.at
  assert.ok(seen.delayed.at - start >= 58, JSON.stringify(seen.delayed))
  assert.ok(seen.slow3.at - start >= 2, `${seen.slow3.at - start}`)
  assert.strictEqual(seen.fail.n, 3)
  assert.strictEqual(seen.fail.retry, '2')
})

// Why: a task is the one call made by a queue, so its arrow starts there
test('a task needs an arrow from its queue to its target, checked in the files and when it is made', async () => {
  const APP = `from katta.gcp import tasks_v2
from katta import APIRouter

router = APIRouter()
client = tasks_v2.CloudTasksClient()
QUEUE = client.queue_path("p", "us-central1", "emails")


@router.post("/x")
def x():
    client.create_task(parent=QUEUE, task={"http_request": {"url": "https://sink/run"}})
    return {}
`
  const build = (arrows, component = 'gcp.cloud-tasks') => buildDesign({
    canvas: { parts: [{ id: 'api', kind: 'server' }, { id: 'jobs', kind: 'queue', component }, { id: 'sink', kind: 'server' }, { id: 'store', kind: 'key-value-store' }], arrows: arrows.map(([from, to]) => ({ from, to })) },
    files: { 'api.py': APP, 'jobs.yaml': QUEUES, 'sink.py': SINK, 'store.yaml': TABLES }, runtime, latency: K.loadLatencyTable(),
  })
  const good = await build([['api', 'jobs'], ['jobs', 'sink'], ['sink', 'store']])
  assert.deepStrictEqual([good.ok, good.errors, good.wiringFound], [true, [], []])
  const missing = await build([['api', 'jobs'], ['sink', 'store']])
  assert.deepStrictEqual(missing.wiringFound.map((w) => w.arrow), [{ from: 'jobs', to: 'sink' }])
  const wrong = await build([['api', 'jobs'], ['jobs', 'sink'], ['sink', 'store']], 'azure.service-bus')
  assert.strictEqual(wrong.ok, false)
  const { trace } = await K.runWorld({ code: `${PRELUDE}    client.create_task(parent=parent, task=task("a"))\n`, parts: [{ ...K.queuePart('jobs', QUEUES), arrows: [] }, { name: 'sink', kind: 'server', file: 'sink.py' }, K.kvPart('store', TABLES)], extraFiles: { 'sink.py': SINK } })
  assert.match(trace.error.message, /needs an arrow from jobs to sink/)
})

// Why: the job calls are answered from the scheduler part's file
test('Cloud Scheduler jobs are read, paused, resumed, run now and deleted; adding one says where', async () => {
  const code = `from katta.gcp import scheduler_v1, exceptions

def refused(cls, fn):
    try:
        fn()
    except cls:
        return
    raise AssertionError("not refused")

def handle():
    client = scheduler_v1.CloudSchedulerClient()
    name = client.job_path("p", "us-central1", "nightly")
    job = client.get_job(name=name)
    assert job.schedule == "0 2 * * *" and job.state == scheduler_v1.Job.State.ENABLED and job.pubsub_target.topic_name == "projects/p/topics/events" and job.schedule_time.hour == 2
    assert client.pause_job(name=name).state == scheduler_v1.Job.State.PAUSED
    assert client.resume_job(request={"name": name}).state == scheduler_v1.Job.State.ENABLED
    client.run_job(name=name)
    assert [j.name for j in client.list_jobs(parent=client.common_location_path("p", "us-central1"))] == [name]
    refused(exceptions.MethodNotImplemented, lambda: client.create_job(parent="x", job=job))
    refused(exceptions.MethodNotImplemented, lambda: client.update_job(job=job))
    refused(exceptions.NotFound, lambda: client.get_job(name=client.job_path("p", "l", "nope")))
    return "ok"
`
  const { result, trace } = await K.runWorld({
    code: code.replace('return "ok"', 'return "ok"\n\ndef read():\n    from katta.gcp import pubsub_v1\n    s = pubsub_v1.SubscriberClient()\n    got = s.pull(subscription=s.subscription_path("p", "watch"), max_messages=5).received_messages\n    return [m.message.data.decode() for m in got]'),
    parts: parts(), extraFiles: { 'sink.py': SINK },
    calls: [{ module: 'app', function: 'handle' }, { advance_ms: 1000 }, { module: 'app', function: 'read' }],
  })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  // run_job sent the payload to its topic
  assert.deepStrictEqual(result.traces.at(-1).response, ['{"job":"night"}'])
  const wanted = officialList('gcp')['gcp.cloud-scheduler'].operations.filter((o) => o.use === 'run-time').map((o) => o.name.split('.')[1])
  for (const method of wanted) assert.ok(code.includes(`.${method}(`) || method === 'delete_job', method)
  const gone = await K.runWorld({
    code: 'from katta.gcp import scheduler_v1, exceptions\ndef handle():\n    client = scheduler_v1.CloudSchedulerClient()\n    name = client.job_path("p", "l", "nightly")\n    client.delete_job(name=name)\n    try:\n        client.get_job(name=name)\n    except exceptions.NotFound:\n        return "gone"\n',
    parts: parts(), extraFiles: { 'sink.py': SINK },
  })
  assert.strictEqual(gone.trace.response, 'gone', JSON.stringify(gone.trace.error))
})

// Why: the real method has no such keyword, so code that passes it fails in the cloud and must fail here
test('a field the real method takes only inside request= raises TypeError as a keyword', async () => {
  const { response } = await run(`${PRELUDE}    out = []
    for call in (lambda: client.run_task(name="x", response_view=1), lambda: client.list_tasks(parent=parent, page_size=1),
                 lambda: client.batch_create_tasks(parent=parent, requests=[], request_id="r")):
        try:
            call()
        except TypeError as e:
            out.append("unexpected keyword argument" in str(e))
    return out
`)
  assert.deepStrictEqual(response, [true, true, true])
})
