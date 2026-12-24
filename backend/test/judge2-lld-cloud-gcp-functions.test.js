// tests: `katta.gcp` Eventarc publishing and Cloud Run functions (plan section 13): the official lists' operations,
// HTTP, CloudEvent and typed functions run in a function part, called by requests, Pub/Sub, Eventarc, Cloud Tasks and
// Cloud Scheduler. No cloud is called.
const { test, before } = require('node:test')
const assert = require('node:assert')
const K = require('./judge2LldKit')
const { coverage } = require('./judge2LldCloudKit')
const { buildDesign } = require('../judge2/lld/build/build')
const { yamlConfig } = require('../judge2/lld/load/workspace')

let runtime
before(async () => { runtime = await K.getPythonRuntime() })

const TOPICS = `topics:
  orders:
    subscriptions:
      - to: onorder
      - to: web
  custom:
    subscriptions:
      - to: onorder
        filter: {ce-type: shop.paid}
`
const TABLES = 'tables:\n  seen:\n    partition_key: {name: id, type: S}\n'
const fn = (name) => ({ name, kind: 'function', file: `${name}.py` })

// an event function that records what it got, and an HTTP one
const ONORDER = `from katta.gcp import functions_framework
from katta import kv
import base64
import json
import logging


@functions_framework.cloud_event
def onorder(cloud_event):
    data = cloud_event.data
    if cloud_event["type"] == "google.cloud.pubsub.topic.v1.messagePublished":
        key = base64.b64decode(data["message"]["data"]).decode()
        extra = data["message"]["attributes"].get("kind", "")
    else:
        key, extra = cloud_event["type"], data["total"]
    logging.info("got %s", key)
    table = kv("seen")
    n = table.get_item(Key={"id": key}).get("Item", {}).get("n", 0) + 1
    table.put_item(Item={"id": key, "n": n, "extra": str(extra), "source": cloud_event["source"]})
    if key == "boom" and n < 2:
        raise ValueError("once")
`
const WEB = `from katta.gcp import functions_framework, flask
from katta import kv


@functions_framework.http
def web(request):
    if request.method == "POST" and request.path == "/":
        table = kv("seen")
        table.put_item(Item={"id": "push-" + str(len(request.get_json()["message"]["data"])), "n": 1})
        return "", 204
    if request.path == "/json":
        return flask.jsonify(name=request.args.get("name", "x"), size=request.args.get("n", 0, type=int)), 201, {"x-a": "1"}
    if request.path == "/echo":
        return {"got": request.get_json(silent=True), "form": dict(request.form)}
    if request.path == "/abort":
        flask.abort(404, "nope")
    if request.path == "/bad":
        return None
    return "hello " + request.headers.get("x-who", "world")
`
// Why a load balancer named lb: a part's code reaches a function through a front part, as on the canvas
const front = (name, target) => ({ name, kind: 'load-balancer', file: `${name}.yaml`, config: yamlConfig(`${name}.yaml`, `load_balancer:\n  rules:\n    - forward_to: ${target}\n  target_groups:\n    ${target}: {}\n`).data, lines: {}, arrows: [target] })
const parts = () => [front('lb', 'web'), K.topicPart('events', TOPICS), K.kvPart('store', TABLES), fn('onorder'), fn('web')]
const files = { 'onorder.py': ONORDER, 'web.py': WEB }

async function run(code, calls = [], opts = {}) {
  const { result, trace, traces } = await K.runWorld({ code, parts: opts.parts || parts(), extraFiles: opts.files || files, calls: [{ module: 'app', function: 'handle' }, ...calls, { actions: [{ part: 'store', action: 'snapshot' }] }] })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  const seen = Object.fromEntries(result.action_results.at(-1).result.tables.seen.map((r) => [r.id, r]))
  return { response: trace.response, seen, traces }
}

// Why: the official lists are what finished services must offer
test('every listed Eventarc and Cloud Run functions operation exists, takes its parameters, or says where', async () => {
  coverage(runtime, { cloud: 'gcp', library: 'katta.gcp', file: 'from katta.gcp import eventarc_v1', parts: parts().slice(1, 3), finished: ['gcp.eventarc', 'gcp.cloud-run-functions'], prelude: `
modules = {"EventarcClient": names["eventarc_v1"], "PublisherClient": names["eventarc_publishing_v1"], "FunctionServiceClient": names["functions_v2"]}
def find(service, cls):
    return names["functions_framework"] if cls == "functions_framework" else getattr(modules[cls], cls)
def make(service, cls):
    return getattr(modules[cls], cls)()
ERROR = names["exceptions"].GoogleAPICallError
` })
})

// Why: view code copied from the docs depends on these rules
test('an HTTP function gets a Flask request and answers as Flask does', async () => {
  const code = `from katta import http

def handle():
    c = http("lb")
    a = c.get("/", headers={"x-who": "you"})
    b = c.get("/json", params={"name": "n", "n": "7"})
    d = c.post("/echo", json={"k": 1})
    e = c.post("/echo", content=b"a=b", headers={"content-type": "application/x-www-form-urlencoded"})
    return [a.text, a.headers["content-type"], b.status_code, b.text, b.headers["x-a"], d.json(), e.json(), c.get("/abort").status_code]
`
  const { response } = await run(code)
  assert.deepStrictEqual(response, ['hello you', 'text/html; charset=utf-8', 201, '{"name":"n","size":7}\n', '1', { got: { k: 1 }, form: {} }, { got: null, form: { a: 'b' } }, 404])
  // a view that returns nothing is a 500, as Flask's error is, and the request's error says why
  const { trace } = await K.runWorld({ code: 'from katta import http\ndef handle():\n    return http("lb").get("/bad").status_code\n', parts: parts(), extraFiles: files })
  assert.strictEqual(trace.response, 500)
  assert.match(trace.error.message, /did not return a valid response/)
})

// Why: each sender has its own event shape, which the function reads by name
test('Pub/Sub and Eventarc reach event functions as CloudEvents, HTTP functions as push requests', async () => {
  const code = `from katta.gcp import pubsub_v1, eventarc_publishing_v1, exceptions
import json

def handle():
    p = pubsub_v1.PublisherClient()
    topic = p.topic_path("demo", "orders")
    p.publish(topic, b"one", kind="new").result()
    p.publish(topic, b"boom").result()
    bus = eventarc_publishing_v1.PublisherClient()
    channel = bus.channel_path("demo", "us-central1", "custom")
    paid = json.dumps({"specversion": "1.0", "id": "1", "source": "//shop", "type": "shop.paid", "data": {"total": 5}})
    other = json.dumps({"specversion": "1.0", "id": "2", "source": "//shop", "type": "shop.other", "data": {"total": 9}})
    bus.publish_events(request={"channel": channel, "text_events": [paid, other]})
    for bad in ("not json", json.dumps({"id": "1"})):
        try:
            bus.publish_events(request={"channel": channel, "text_events": [bad]})
        except exceptions.InvalidArgument:
            continue
        raise AssertionError("accepted")
    event = eventarc_publishing_v1.CloudEvent(id="3", source="//shop", type="shop.paid", text_data=json.dumps({"total": 7}))
    bus.publish(request={"message_bus": bus.message_bus_path("demo", "l", "custom"), "proto_message": event})
    return "ok"
`
  const { seen, traces } = await run(code, [{ advance_ms: 600000 }])
  assert.deepStrictEqual([seen.one.extra, seen.one.source], ['new', '//pubsub.googleapis.com/projects/katta-project/topics/orders'])
  assert.strictEqual(seen.boom.n, 2, 'a raise is delivered again')
  assert.strictEqual(seen['shop.paid'].n, 2)
  assert.ok(!seen['shop.other'], 'the filter keeps other types away')
  assert.ok(Object.keys(seen).some((k) => k.startsWith('push-')), 'the HTTP function got the push body')
})

// Why: the three ways a GCP design starts a function without a front part
test('a typed function, a function reached by a task, and one started by a job', async () => {
  const typed = `from katta.gcp import functions_framework


class Ask:
    def __init__(self, n):
        self.n = n

    @staticmethod
    def from_dict(d):
        return Ask(d["n"])


class Answer:
    def __init__(self, n):
        self.n = n

    def to_dict(self):
        return {"double": self.n * 2}


@functions_framework.typed
def calc(ask: Ask) -> Answer:
    return Answer(ask.n)
`
  const job = `from katta.gcp import functions_framework
from katta import kv


@functions_framework.http
def job(request):
    kv("seen").put_item(Item={"id": request.headers.get("x-cloudscheduler-jobname", "task"), "n": 1, "body": request.get_data(as_text=True)})
    return "ok"
`
  const all = [front('lb', 'calc'), K.kvPart('store', TABLES), fn('calc'), fn('job'), K.queuePart('jobs', 'queues:\n  emails: {}\n'),
    { name: 'cron', kind: 'scheduler', file: 'cron.yaml', config: { schedules: { nightly: { every: '5 minutes', target: 'job', payload: { a: 1 } } } }, lines: {} }]
  const code = `from katta import http
from katta.gcp import tasks_v2

def handle():
    client = tasks_v2.CloudTasksClient()
    client.create_task(parent=client.queue_path("p", "l", "emails"), task={"http_request": {"url": "https://us-central1-p.cloudfunctions.net/job", "body": b"hi"}})
    return http("lb").post("/", json={"n": 4}).json()
`
  const { response, seen } = await run(code, [{ advance_ms: 301000 }], { parts: all, files: { 'calc.py': typed, 'job.py': job } })
  assert.deepStrictEqual(response, { double: 8 })
  assert.strictEqual(seen.task.body, 'hi')
  assert.strictEqual(seen.nightly.body, '{"a": 1}')
})

const build = (component, code, extra = {}) => buildDesign({
  canvas: { parts: [{ id: 'web', kind: 'function', component, ...extra }, { id: 'store', kind: 'key-value-store' }, { id: 'media', kind: 'object-storage' }], arrows: [{ from: 'web', to: 'store' }, ...(extra.arrows || [])] },
  files: { 'web.py': code, 'store.yaml': TABLES, 'media.yaml': 'buckets:\n  images: {}\n' }, runtime, latency: K.loadLatencyTable(),
})

// Why: mistakes of the file or the drawing must be told before a run
test('a function file builds; a missing entry point, two entry points and a bucket trigger are told', async () => {
  const good = await build('gcp.cloud-run-functions', WEB)
  assert.deepStrictEqual([good.ok, good.errors], [true, []])
  const none = await build('gcp.cloud-run-functions', 'from katta.gcp import functions_framework\n')
  assert.strictEqual(none.ok, false)
  const two = await build('gcp.cloud-run-functions', `${WEB}\n\n@functions_framework.http\ndef other(request):\n    return ""\n`)
  assert.strictEqual(two.ok, true, JSON.stringify(two.errors))
  const unnamed = await build('gcp.cloud-run-functions', `${WEB.replace('def web', 'def a')}\n\n@functions_framework.http\ndef b(request):\n    return ""\n`)
  assert.match(unnamed.errors[0].message, /several functions/)
  const bucket = await build('gcp.cloud-run-functions', ONORDER.replace('def onorder', 'def web'), { arrows: [] })
  assert.strictEqual(bucket.ok, true)
  const fed = await buildDesign({
    canvas: { parts: [{ id: 'web', kind: 'function' }, { id: 'store', kind: 'key-value-store' }, { id: 'media', kind: 'object-storage' }], arrows: [{ from: 'web', to: 'store' }, { from: 'media', to: 'web' }] },
    files: { 'web.py': WEB, 'store.yaml': TABLES, 'media.yaml': 'buckets:\n  images: {}\n' }, runtime, latency: K.loadLatencyTable(),
  })
  assert.match(fed.wiringFound[0].message, /Cloud Storage event triggers are not simulated/)
})

// Why: the page writes `source` for every arrow from a queue; Cloud Tasks sends to the function itself, so that arrow is
// the right drawing, while a queue with nobody to send its messages stays an error
test('an arrow from a Cloud Tasks queue to a function builds; one from a queue nobody sends is told', async () => {
  const fed = (component) => buildDesign({
    canvas: { parts: [{ id: 'web', kind: 'function', component: 'gcp.cloud-run-functions', settings: { source: 'jobs' } }, { id: 'jobs', kind: 'queue', ...(component ? { component } : {}) }, { id: 'store', kind: 'key-value-store' }],
      arrows: [{ from: 'jobs', to: 'web' }, { from: 'web', to: 'store' }] },
    files: { 'web.py': WEB, 'jobs.yaml': 'queues:\n  jobs: {}\n', 'store.yaml': TABLES }, runtime, latency: K.loadLatencyTable(),
  })
  const tasks = await fed('gcp.cloud-tasks')
  assert.deepStrictEqual([tasks.ok, tasks.errors, tasks.wiringFound], [true, [], []])
  const plain = await fed(null)
  assert.match(JSON.stringify([plain.errors, plain.wiringFound]), /reads no queue/)
})

// Why: copied code starts with the real imports
test('functions code is taken with its imports changed only', () => {
  const found = runtime.parseFiles({ 'app.py': 'import functions_framework\nimport flask\nfrom cloudevents.http import CloudEvent\n' })['app.py'].violations
  assert.deepStrictEqual(found.map((v) => v.line), [1, 2, 3])
  assert.match(found[0].message, /from katta\.gcp import functions_framework/)
})
