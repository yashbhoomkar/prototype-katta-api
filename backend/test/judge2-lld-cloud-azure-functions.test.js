// tests: Azure Functions' Python v2 programming model in `katta.azure` (plan section 13): a function part whose file
// makes a FunctionApp is checked when built and run by what called it, with the SDK's objects, bindings that make the
// same part calls as the clients, and the host's rules for routes, retries, poison messages and checkpoints.
const { test, before } = require('node:test')
const assert = require('node:assert')
const K = require('./judge2LldKit')
const { buildDesign } = require('../judge2/lld/build/build')
const LIST = require('../judge2/lld/cloud/ops/azure.json').services
const { yamlConfig } = require('../judge2/lld/load/workspace')

let runtime
before(async () => { runtime = await K.getPythonRuntime() })

const HEAD = 'import json\nimport logging\nfrom katta.azure import functions as func\n'
const TABLE = '{partition_key: {name: PartitionKey, type: S}, sort_key: {name: RowKey, type: S}}'
const TABLES = `tables:\n  links: ${TABLE}\n  seen: ${TABLE}\n`
const QUEUES = 'queues:\n  jobs: {}\n  jobs-poison: {}\n  plain: {}\n'
const BUS = 'queues:\n  orders: {}\ntopics:\n  news:\n    subscriptions:\n      mail: {}\n'
const HUB = 'topics:\n  clicks: {}\n  logs: {}\n'
const az = (spec, component) => ({ ...spec, component })
const fnPart = (extra = {}) => ({ name: 'fn', kind: 'function', file: 'fn.py', ...extra })
const store = () => az(K.kvPart('store', TABLES), 'azure.table-storage')
const queue = () => az(K.queuePart('q', QUEUES), 'azure.queue-storage')
const bus = () => az(K.queuePart('bus', BUS), 'azure.service-bus')
const hub = () => az(K.streamPart('hub', HUB, 2), 'azure.event-hubs')

// Why one wrapper: a world with the function file, a driver module `app.handle` and the parts it needs
// Why a load balancer named lb: a part's code reaches a function through a front part, as on the canvas
const front = () => {
  const { data, lines } = yamlConfig('lb.yaml', 'load_balancer:\n  rules:\n    - forward_to: fn\n  target_groups:\n    fn: {}\n')
  return { name: 'lb', kind: 'load-balancer', file: 'lb.yaml', config: data, lines, arrows: ['fn'] }
}
async function world(fn, { parts = [], app = 'def handle():\n    return 1\n', calls = [{ module: 'app', function: 'handle' }], part = fnPart() } = {}) {
  const out = await K.runWorld({ code: app, extraFiles: { 'fn.py': HEAD + fn }, parts: [part, front(), ...parts], calls })
  assert.ok(out.result.ok, JSON.stringify(out.result.violations))
  return { ...out, deliveries: out.result.deliveries }
}
const drive = (body) => `from katta import http, queue, topic, stream\nfrom katta.azure import *\ndef handle():\n    web = http("lb")\n${body}`
const snapshot = (...names) => ({ actions: names.map((part) => ({ part, action: 'snapshot' })) })
const go = { module: 'app', function: 'handle' }
const hops = (t) => t.hops.map((h) => `${h.part} ${h.operation}`)
const logs = (deliveries) => deliveries.flatMap((d) => d.logs)

// ---- the small complete design ----------------------------------------------------------------------------------

const LINKS = `
app = func.FunctionApp(http_auth_level=func.AuthLevel.ANONYMOUS)

@app.route(route="links", methods=["POST"])
@app.table_output(arg_name="row", connection="Store", table_name="links")
@app.queue_output(arg_name="msg", queue_name="jobs", connection="Store")
def create_link(req: func.HttpRequest, row: func.Out[str], msg: func.Out[str]) -> func.HttpResponse:
    body = req.get_json()
    row.set(json.dumps({"PartitionKey": "l", "RowKey": body["code"], "url": body["url"]}))
    msg.set(json.dumps({"code": body["code"]}))
    logging.info("made %s", body["code"])
    return func.HttpResponse(json.dumps(body), status_code=201, mimetype="application/json")

@app.route(route="links/{code}", methods=["GET"])
@app.table_input(arg_name="row", connection="Store", table_name="links", partition_key="l", row_key="{code}")
def open_link(req: func.HttpRequest, row) -> func.HttpResponse:
    if row is None:
        return func.HttpResponse(status_code=404)
    return func.HttpResponse(row, mimetype="application/json")

@app.queue_trigger(arg_name="msg", queue_name="jobs", connection="Store")
@app.table_output(arg_name="seen", connection="Store", table_name="seen")
def work(msg: func.QueueMessage, seen: func.Out[str], context: func.Context):
    data = msg.get_json()
    seen.set(json.dumps({"PartitionKey": "s", "RowKey": data["code"], "n": msg.dequeue_count}))
    logging.warning("got %s in %s", data["code"], context.function_name)
`
const ENDPOINTS = {
  callers: {},
  endpoints: [{ method: 'POST', path: '/links', called_by: ['customer'] }, { method: 'GET', path: '/links/{code}', called_by: ['customer'] }],
}
const design = (code, arrows = [['c', 'fn'], ['fn', 'store'], ['fn', 'q'], ['q', 'fn']], extra = [], files = {}) => buildDesign({
  canvas: {
    parts: [{ id: 'c', kind: 'client', caller: 'customer' }, { id: 'fn', kind: 'function', component: 'azure.functions' },
      { id: 'store', kind: 'key-value-store', component: 'azure.table-storage' }, { id: 'q', kind: 'queue', component: 'azure.queue-storage' }, ...extra],
    arrows: arrows.map(([from, to]) => ({ from, to })),
  },
  files: { 'fn.py': HEAD + code, 'store.yaml': TABLES, 'q.yaml': QUEUES, ...files },
  problem: ENDPOINTS,
  runtime,
  latency: K.loadLatencyTable(),
})

// Why: the whole path a reader builds: HTTP in, two output bindings, a second function off the queue
test('a small design builds, wires and runs: HTTP writes a table and a queue, a second function reads the queue', async () => {
  const built = await design(LINKS)
  assert.deepStrictEqual([built.ok, built.errors, built.wiringFound], [true, [], []])
  const send = (method, path, body) => ({ send: { method, path, caller: 'customer', ...(body && { body }) } })
  const r = runtime.runInWorld({
    seed: 1, files: { 'fn.py': HEAD + LINKS }, parts: built.parts, latency: K.loadLatencyTable(), frontdoor: built.frontdoor,
    calls: [send('POST', '/links', { code: 'abc', url: 'http://x' }), send('GET', '/links/abc'), send('GET', '/links/no'), { advance_ms: 1000 }, snapshot('store', 'q')],
  })
  assert.ok(r.ok, JSON.stringify(r.violations))
  assert.deepStrictEqual(r.traces.map((t) => t.response.status_code), [201, 200, 404])
  assert.deepStrictEqual(r.traces[0].logs, ['INFO: made abc'])
  assert.deepStrictEqual(hops(r.traces[0]), ['main.py POST /links', 'fn POST /links', 'store PutItem', 'q SendMessage'])
  assert.deepStrictEqual(r.deliveries.map(hops), [['q ReceiveMessage', 'fn queue_trigger jobs', 'store PutItem', 'q DeleteMessage']])
  assert.deepStrictEqual(r.deliveries[0].logs, ['WARNING: got abc in work'])
  const [tables, queues] = r.action_results.map((a) => a.result)
  assert.deepStrictEqual(tables.tables.seen, [{ PartitionKey: 's', RowKey: 'abc', n: 1 }])
  assert.deepStrictEqual(queues.queues.jobs, [])
})

// Why: a binding that stored or cost differently from the client would make a design pass by how it is written
test('output and input bindings leave the same state at the same calls and times as the clients', async () => {
  const bound = `
app = func.FunctionApp()

@app.queue_trigger(arg_name="msg", queue_name="plain", connection="X")
@app.table_output(arg_name="row", connection="X", table_name="links")
@app.queue_output(arg_name="out", queue_name="jobs", connection="X")
@app.blob_output(arg_name="copy", path="files/{queueTrigger}.txt", connection="X")
def work(msg, row: func.Out[str], out: func.Out[str], copy: func.Out[str]):
    row.set(json.dumps({"PartitionKey": "p", "RowKey": msg.get_body().decode()}))
    out.set("next")
    copy.set("hello")
`
  const clients = `
from katta.azure import TableClient, QueueClient, BlobServiceClient, BinaryBase64EncodePolicy
app = func.FunctionApp()

@app.queue_trigger(arg_name="msg", queue_name="plain", connection="X")
def work(msg):
    key = msg.get_body().decode()
    TableClient.from_connection_string("x", "links").create_entity({"PartitionKey": "p", "RowKey": key})
    QueueClient.from_connection_string("x", "jobs", message_encode_policy=BinaryBase64EncodePolicy()).send_message(b"next")
    BlobServiceClient().get_blob_client("files", key + ".txt").upload_blob("hello", overwrite=True)
`
  const parts = () => [store(), queue(), az(K.blobPart('disk', 'buckets:\n  files: {}\n'), 'azure.blob-storage')]
  const app = drive('    queue("plain").send_message(MessageBody="aGk=")\n')
  const footprint = async (code) => {
    const { result, deliveries } = await world(code, { parts: parts(), app, calls: [go, { advance_ms: 1000 }, snapshot('store', 'q', 'disk')] })
    assert.deepStrictEqual(deliveries.map((d) => d.response.error), [null])
    return { state: result.action_results.map((a) => a.result), calls: deliveries[0].hops.filter((h) => h.part !== 'fn').map((h) => `${h.part} ${h.operation} ${h.end_ms - h.start_ms}`) }
  }
  assert.deepStrictEqual(await footprint(bound), await footprint(clients))
})

// ---- HTTP ---------------------------------------------------------------------------------------------------------

const WEB = `
app = func.FunctionApp()
bp = func.Blueprint()

@app.route(route="items/{id:int}", methods=["GET"])
def by_number(req: func.HttpRequest):
    return "number " + req.route_params.get("id")

@app.route(route="items/{name}", methods=[func.HttpMethod.GET])
def by_name(req):
    return "name " + req.route_params["name"]

@app.route(route="items/mine", methods=["GET"])
def mine(req):
    return "mine"

@app.route(route="files/{*path}")
def files(req):
    return req.route_params["path"]

@app.route()
def hello(req):
    return func.HttpResponse(json.dumps([req.method, req.params.get("q"), req.headers.get("X-Who"), req.url]), headers={"X-Out": "1"})

@bp.route(route="form", methods=["POST"])
def form(req):
    return req.form["a"] + "|" + req.form.get("b", "?") + "|" + str(len(req.get_body()))

@bp.function_name(name="Nothing")
@bp.route(route="nothing/{x?}")
def nothing(req):
    return None

@app.route(route="boom")
def boom(req):
    raise ValueError("broken")

@app.route(route="bad")
def bad(req):
    return {"a": 1}

app.register_functions(bp)
`

// Why: the route decides which function a reader's request reaches, and what the host answers when none does
test('routes, constraints, methods, the /api prefix, request and response objects, and errors', async () => {
  const { trace } = await world(WEB, {
    app: drive(`    out = []
    for path in ["/items/7", "/api/items/abc", "/API/items/mine", "/files/a/b.txt", "/nothing", "/api/nothing/1"]:
        r = web.get(path)
        out.append([r.status_code, r.text])
    r = web.get("/api/hello?q=2", headers={"X-Who": "me"})
    out.append([r.status_code, r.json(), r.headers["x-out"], r.headers["content-type"]])
    r = web.post("/form", content="a=1&b=%20x", headers={"content-type": "application/x-www-form-urlencoded"})
    out.append([r.status_code, r.text])
    body = "--zz\\r\\nContent-Disposition: form-data; name=\\"a\\"\\r\\n\\r\\nA\\r\\n--zz--\\r\\n"
    r = web.post("/form", content=body, headers={"content-type": "multipart/form-data; boundary=zz"})
    out.append([r.status_code, r.text[:4]])
    for path, method in [("/items/7", "DELETE"), ("/nope", "GET"), ("/boom", "GET"), ("/bad", "GET")]:
        out.append(web.request(method, path).status_code)
    return out
`),
  })
  // the request's own record of the two functions that failed
  assert.strictEqual(trace.error.message, 'broken')
  assert.deepStrictEqual(trace.response, [
    [200, 'number 7'], [200, 'name abc'], [200, 'mine'], [200, 'a/b.txt'], [204, ''], [204, ''],
    [200, ['GET', '2', 'me', 'https://fn.azurewebsites.net/api/hello?q=2'], '1', 'text/plain; charset=utf-8'],
    [200, '1| x|10'], [200, 'A|?|'], 404, 404, 500, 500,
  ])
})

// ---- queues and Service Bus ---------------------------------------------------------------------------------------

// Why: a failing message must end where it would at work: five tries, then the poison queue
test('a failing queue message is retried five times and moved to the poison queue; a plain one cannot be read', async () => {
  const fn = `
app = func.FunctionApp()

@app.queue_trigger(arg_name="msg", queue_name="jobs", connection="X")
def work(msg: func.QueueMessage):
    logging.info("try %s", msg.dequeue_count)
    raise RuntimeError("no")

@app.queue_trigger(arg_name="msg", queue_name="plain", connection="X")
def other(msg):
    logging.info("never")
`
  const { result, deliveries } = await world(fn, {
    parts: [queue()],
    app: drive('    queue("jobs").send_message(MessageBody="aGk=")\n    queue("plain").send_message(MessageBody="not base64!")\n'),
    calls: [go, { advance_ms: 5000 }, snapshot('q')],
  })
  assert.deepStrictEqual(logs(deliveries), [1, 2, 3, 4, 5].map((n) => `INFO: try ${n}`))
  const queues = result.action_results[0].result.queues
  assert.deepStrictEqual([queues.jobs, queues.plain, queues['jobs-poison'].map((m) => m.Body)], [[], [], ['aGk=']])
  assert.ok(deliveries.some((d) => d.response && d.response.error && d.response.error.errorType === 'MessageDecodingFailed'))
})

// Why: a queue and a topic's subscription give the SDK's message, and a failure dead-letters after ten deliveries
test('Service Bus queue and topic triggers, the message object, output bindings and the dead-letter queue', async () => {
  const fn = `
app = func.FunctionApp()

@app.service_bus_queue_trigger(arg_name="m", queue_name="orders", connection="X")
def order(m: func.ServiceBusMessage):
    body = m.get_body().decode()
    if body == "bad":
        raise ValueError("bad")
    logging.info("order %s %s %s %s", body, m.delivery_count, m.subject, m.application_properties["k"])

@app.service_bus_topic_trigger(arg_name="m", topic_name="news", subscription_name="mail", connection="X")
def mail(m):
    logging.info("mail %s", m.get_body().decode())

@app.service_bus_queue_trigger(arg_name="m", queue_name="orders/$deadletterqueue", connection="X")
def dead(m):
    logging.info("dead %s %s", m.get_body().decode(), m.dead_letter_reason)

@app.route(route="pub", auth_level=func.AuthLevel.ANONYMOUS)
@app.service_bus_topic_output(arg_name="out", topic_name="news", connection="X")
def pub(req, out: func.Out[str]):
    out.set("hello")
    return "ok"
`
  const { deliveries } = await world(fn, {
    parts: [bus()],
    app: drive(`    s = ServiceBusClient("ns", None).get_queue_sender("orders")
    s.send_messages(ServiceBusMessage("a", subject="s", application_properties={"k": "v"}))
    s.send_messages(ServiceBusMessage("bad"))
    return web.get("/pub").text
`),
    calls: [go, { advance_ms: 5000 }],
  })
  assert.deepStrictEqual(logs(deliveries).sort(), ['INFO: dead bad MaxDeliveryCountExceeded', 'INFO: mail hello', 'INFO: order a 1 s v'])
  assert.strictEqual(deliveries.filter((d) => d.response && d.response.error).length, 10)
})

// ---- event streams, Event Grid, timers ----------------------------------------------------------------------------

// Why: a hub trigger takes one event or a batch per partition, and moves its checkpoint even when the run failed
test('Event Hubs and Kafka triggers: single and many, consumer groups, checkpoints and the retry policy', async () => {
  const fn = `
app = func.FunctionApp()

@app.event_hub_message_trigger(arg_name="e", event_hub_name="clicks", connection="X")
def one(e: func.EventHubEvent):
    logging.info("one %s %s %s", e.get_body().decode(), e.partition_key, e.sequence_number)
    if e.get_body() == b"a":
        raise ValueError("lost")

@app.event_hub_message_trigger(arg_name="events", event_hub_name="clicks", connection="X", consumer_group="g2", cardinality="many")
def many(events):
    logging.info("many %s", ",".join(e.get_body().decode() for e in events))

@app.kafka_trigger(arg_name="k", topic="logs", broker_list="B")
@app.retry(strategy="fixed_delay", max_retry_count="2", delay_interval="00:00:05")
def kafka(k: func.KafkaEvent, context: func.Context):
    logging.info("kafka %s %s %s", k.get_body().decode(), k.key, context.retry_context.retry_count)
    raise ValueError("again")
`
  const { deliveries } = await world(fn, {
    parts: [hub()],
    app: drive(`    stream("clicks").send("u", "a")
    stream("clicks").send("u", "b")
    stream("logs").send("k1", "x")
`),
    calls: [go, { advance_ms: 30000 }],
  })
  const said = logs(deliveries)
  assert.deepStrictEqual(said.filter((l) => l.startsWith('INFO: one')).map((l) => l.split(' ').slice(2, 4)), [['a', 'u'], ['b', 'u']])
  assert.deepStrictEqual(said.filter((l) => l.startsWith('INFO: many')), ['INFO: many a,b'])
  assert.deepStrictEqual(said.filter((l) => l.startsWith('INFO: kafka')), [0, 1, 2].map((n) => `INFO: kafka x k1 ${n}`))
  // three runs, each the policy's delay after the one before
  const at = deliveries.filter((d) => d.logs.some((l) => l.startsWith('INFO: kafka'))).map((d) => d.hops.find((h) => h.part === 'fn').start_ms)
  assert.ok(at.length === 3 && at[1] - at[0] >= 5000 && at[2] - at[1] >= 5000, JSON.stringify(at))
})

// Why: the Event Grid event a function gets, and an output that publishes back through the same topic part
test('Event Grid trigger and output, and a timer that the scheduler part fires', async () => {
  const fn = `
app = func.FunctionApp()

@app.event_grid_trigger(arg_name="event")
def on_grid(event: func.EventGridEvent):
    logging.info("grid %s %s %s", event.event_type, event.subject, event.get_json()["n"])

@app.timer_trigger(arg_name="timer", schedule="0 */5 * * * *")
@app.event_grid_output(arg_name="out", topic_endpoint_uri="shop", topic_key_setting="K")
def tick(timer: func.TimerRequest, out: func.Out[func.EventGridOutputEvent]):
    out.set(func.EventGridOutputEvent(id="1", data={"n": 1}, subject="s", event_type="made", event_time=None, data_version="1"))
`
  const grid = az(K.topicPart('grid', 'topics:\n  shop:\n    subscriptions:\n      - to: fn\n'), 'azure.event-grid')
  const { data, lines } = yamlConfig('s.yaml', 'schedules:\n  five:\n    every: 5 minutes\n    target: fn\n')
  const { deliveries } = await world(fn, { parts: [grid, { name: 's', kind: 'scheduler', file: 's.yaml', config: data, lines }], calls: [go, { advance_ms: 660000 }] })
  assert.deepStrictEqual(logs(deliveries), ['INFO: grid made s 1', 'INFO: grid made s 1'])
  assert.ok(deliveries.flatMap(hops).includes('fn timer_trigger five'))
})

// ---- bindings of stores -------------------------------------------------------------------------------------------

// Why: each input reads and each output writes what the service would, under the expressions of the request
test('Cosmos DB, blob, SQL and table bindings, generic bindings and binding expressions', async () => {
  const fn = `
app = func.FunctionApp()

@app.route(route="save/{id}")
@app.cosmos_db_output(arg_name="doc", connection="X", database_name="db", container_name="people")
@app.generic_output_binding(arg_name="file", type="blob", path="files/{id}.txt", connection="X")
@app.sql_output(arg_name="row", command_text="dbo.Notes", connection_string_setting="X")
def save(req, doc: func.Out[func.Document], file: func.Out[bytes], row: func.Out[func.SqlRow]):
    who = req.route_params["id"]
    doc.set(func.Document.from_dict({"id": who, "name": req.params["name"]}))
    file.set(b"hi")
    row.set(func.SqlRow.from_dict({"Id": who, "Title": req.params["name"]}))
    return "saved"

@app.route(route="load/{id}")
@app.cosmos_db_input(arg_name="docs", connection="X", database_name="db", container_name="people", id="{id}", partition_key="{id}")
@app.cosmos_db_input(arg_name="same", connection="X", database_name="db", container_name="people", sql_query="SELECT * FROM c WHERE c.name = {Query.name}")
@app.blob_input(arg_name="file", path="files/{id}.txt", connection="X")
@app.sql_input(arg_name="rows", command_text="select [Id], [Title] from dbo.Notes where [Id] = @Id", parameters="@Id={id}", connection_string_setting="X")
def load(req, docs: func.DocumentList, same, file: func.InputStream, rows: func.SqlRowList):
    return func.HttpResponse(json.dumps([docs[0]["name"], len(same), file.read().decode(), file.name, [r.to_dict() for r in rows]]))
`
  const parts = [az(K.docsPart('cosmos', 'collections:\n  people: {partition_key: /id}\n'), 'azure.cosmos-db'), az(K.blobPart('disk', 'buckets:\n  files: {}\n'), 'azure.blob-storage'), K.sqlPart('db', 'CREATE TABLE notes (id text primary key, title text);')]
  const { trace } = await world(fn, {
    parts,
    app: drive(`    web.get("/save/7?name=ann")
    web.get("/save/7?name=bo")
    return web.get("/load/7?name=bo").json()
`),
  })
  assert.strictEqual(trace.error, null, JSON.stringify(trace))
  assert.deepStrictEqual(trace.response, ['bo', 1, 'hi', 'files/7.txt', [{ Id: '7', Title: 'bo' }]])
})

// Why: a Cosmos DB binding is the host using the service, so a container partitioned on another property than the id
//   must behave, cost and page exactly as with the client
test('Cosmos DB bindings leave the same state, calls and times as the client, with the real query language', async () => {
  const people = () => az(K.docsPart('cosmos', 'collections:\n  people: {partition_key: /city, unique_keys: [[/email]]}\n'), 'azure.cosmos-db')
  const bound = `
app = func.FunctionApp()

@app.route(route="save/{city}/{id}")
@app.cosmos_db_output(arg_name="doc", connection="X", database_name="db", container_name="people")
def save(req, doc: func.Out[func.DocumentList]):
    who = req.route_params
    doc.set(func.DocumentList([func.Document.from_dict({"id": who["id"], "city": who["city"], "email": req.params["m"]})]))
    return "saved"

@app.route(route="load/{city}/{id}")
@app.cosmos_db_input(arg_name="one", connection="X", database_name="db", container_name="people", id="{id}", partition_key="{city}")
@app.cosmos_db_input(arg_name="none", connection="X", database_name="db", container_name="people", id="{id}", partition_key="elsewhere")
@app.cosmos_db_input(arg_name="near", connection="X", database_name="db", container_name="people", sql_query="SELECT TOP 5 c.id, UPPER(c.email) AS m FROM c WHERE c.city = {city} AND STARTSWITH(c.email, {Query.p}) ORDER BY c.id DESC")
@app.cosmos_db_input(arg_name="town", connection="X", database_name="db", container_name="people", partition_key="{city}")
def load(req, one: func.DocumentList, none: func.DocumentList, near: func.DocumentList, town: func.DocumentList):
    return func.HttpResponse(json.dumps([one[0]["email"], sorted(k for k in one[0].keys() if k in ("id", "_etag")),
                                         len(none), [d.to_dict() for d in near], [d["id"] for d in town]]))
`
  const clients = `
from katta.azure import CosmosClient, exceptions
app = func.FunctionApp()
box = CosmosClient("https://acc.documents.azure.com", "key").get_database_client("db").get_container_client("people")

@app.route(route="save/{city}/{id}")
def save(req):
    who = req.route_params
    box.upsert_item({"id": who["id"], "city": who["city"], "email": req.params["m"]})
    return "saved"

@app.route(route="load/{city}/{id}")
def load(req):
    who = req.route_params
    one = box.read_item(who["id"], who["city"])
    try:
        none = [box.read_item(who["id"], "elsewhere")]
    except exceptions.CosmosResourceNotFoundError:
        none = []
    near = list(box.query_items("SELECT TOP 5 c.id, UPPER(c.email) AS m FROM c WHERE c.city = @c AND STARTSWITH(c.email, @p) ORDER BY c.id DESC",
                                parameters=[{"name": "@c", "value": who["city"]}, {"name": "@p", "value": req.params["p"]}],
                                enable_cross_partition_query=True))
    town = [d["id"] for d in box.query_items("SELECT * FROM c", partition_key=who["city"])]
    return func.HttpResponse(json.dumps([one["email"], ["_etag", "id"], len(none), near, town]))
`
  // Why the first save is the world's first Cosmos DB call: the client's upsert must not depend on an earlier one
  const app = drive(`    web.get("/save/pune/1?m=ann@x")
    web.get("/save/pune/2?m=abe@x")
    web.get("/save/goa/3?m=amy@x")
    web.get("/save/pune/1?m=ada@x")
    clash = web.get("/save/pune/4?m=abe@x").status_code
    return [clash, web.get("/load/pune/1?p=a").json()]
`)
  const run = async (code) => {
    const { trace, result } = await world(code, { parts: [people()], app, calls: [go, snapshot('cosmos')] })
    return {
      response: trace.response,
      calls: trace.hops.filter((h) => h.part === 'cosmos').map((h) => `${h.operation} ${h.end_ms - h.start_ms} ${h.detail && h.detail.plan}`),
      state: result.action_results[0].result,
    }
  }
  const got = await run(bound)
  assert.deepStrictEqual(got.response, [500, ['ada@x', ['_etag', 'id'], 0, [{ id: '2', m: 'ABE@X' }, { id: '1', m: 'ADA@X' }], ['1', '2']]])
  assert.deepStrictEqual(got, await run(clients))
})

// Why: the generic part once had its own `az.upsert` with other arguments, which broke whichever side called second
test('a first upsert_item and a cosmos_db_output after other Cosmos DB calls both write', async () => {
  const fn = `
from katta.azure import CosmosClient
app = func.FunctionApp()
box = CosmosClient("https://acc.documents.azure.com", "key").get_database_client("db").get_container_client("people")

@app.route(route="first")
def first(req):
    box.upsert_item({"id": "a"})
    return box.read_item("a", "a")["id"]

@app.route(route="then")
@app.cosmos_db_output(arg_name="doc", connection="X", database_name="db", container_name="people")
def then(req, doc: func.Out[func.Document]):
    doc.set(func.Document.from_dict({"id": "b"}))
    return "saved"
`
  const { trace } = await world(fn, {
    parts: [az(K.docsPart('cosmos', 'collections:\n  people: {partition_key: /id}\n'), 'azure.cosmos-db')],
    app: drive('    return [web.get("/first").text, web.get("/then").status_code]\n'),
  })
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  assert.deepStrictEqual(trace.response, ['a', 200])
})

// Why: one id may live in two partitions (two tenants), and a binding that ignores partition_key would leak one to the other
test('a Cosmos DB input binding reads only the partition it names, in both spellings', async () => {
  const fn = `
from katta.azure import CosmosClient
app = func.FunctionApp()

@app.route(route="seed")
def seed(req):
    box = CosmosClient("u", "k").get_database_client("db").get_container_client("notes")
    for tenant in ("acme", "globex"):
        box.create_item({"id": "1", "tenant": tenant})
    return "ok"

@app.route(route="read/{tenant}")
@app.cosmos_db_input(arg_name="one", connection="X", database_name="db", container_name="notes", id="1", partition_key="{tenant}")
@app.cosmos_db_input(arg_name="every", connection="X", database_name="db", container_name="notes", partition_key="{tenant}")
@app.cosmos_db_input_v3(arg_name="old", database_name="db", collection_name="notes", connection_string_setting="X", id="1", partition_key="{tenant}")
def read(req, one, every, old):
    return func.HttpResponse(json.dumps([[d["tenant"] for d in docs] for docs in (one, every, old)]))
`
  const { trace } = await world(fn, {
    parts: [az(K.docsPart('cosmos', 'collections:\n  notes: {partition_key: /tenant}\n'), 'azure.cosmos-db')],
    app: drive('    web.get("/seed")\n    return [web.get("/read/globex").json(), web.get("/read/acme").json()]\n'),
  })
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  assert.deepStrictEqual(trace.response, [[['globex'], ['globex'], ['globex']], [['acme'], ['acme'], ['acme']]])
})

// Why: a failed binding fails the run with the client's own error, naming the decorator
test('a Cosmos DB binding fails as the client does', async () => {
  const fn = `
app = func.FunctionApp()

@app.queue_trigger(arg_name="msg", queue_name="plain", connection="X")
@app.cosmos_db_output(arg_name="doc", connection="X", database_name="db", container_name="people")
def work(msg, doc: func.Out[str]):
    doc.set(json.dumps({"id": "a/b"}))
`
  const { deliveries } = await world(fn, {
    parts: [queue(), az(K.docsPart('cosmos', 'collections:\n  people: {partition_key: /id}\n'), 'azure.cosmos-db')],
    app: drive('    queue("plain").send_message(MessageBody="aGk=")\n'),
    calls: [go, { advance_ms: 1000 }],
  })
  assert.deepStrictEqual(deliveries[0].response.error, { errorType: 'ValueError', errorMessage: 'cosmos_db_output (doc): Id contains illegal chars.' })
})

// Why: the other outputs, and an output the function did not set writes nothing
test('queue lists, Event Hubs and Kafka outputs, $return, and an unset output', async () => {
  const fn = `
from typing import List
app = func.FunctionApp()

@app.route(route="go")
@app.queue_output(arg_name="many", queue_name="jobs", connection="X")
@app.event_hub_output(arg_name="hub", event_hub_name="clicks", connection="X")
@app.kafka_output(arg_name="k", topic="logs", broker_list="B")
@app.queue_output(arg_name="idle", queue_name="plain", connection="X")
def go(req, many: func.Out[List[str]], hub: func.Out[str], k: func.Out[str], idle: func.Out[str]):
    many.set(["a", "b"])
    hub.set("e")
    k.set("l")
    return "ok"

@app.queue_trigger(arg_name="msg", queue_name="jobs2", connection="X")
@app.queue_output(arg_name="$return", queue_name="plain", connection="X")
def ret(msg):
    return "r"
`
  const { traces, result } = await world(fn, {
    parts: [az(K.queuePart('q', QUEUES + '  jobs2: {}\n'), 'azure.queue-storage'), hub()],
    app: drive('    web.get("/go")\n    queue("jobs2").send_message(MessageBody="cg==")\n'),
    calls: [go, { advance_ms: 1000 }, snapshot('q', 'hub')],
  })
  assert.strictEqual(traces[0].error, null, JSON.stringify(traces[0].error))
  const called = hops(traces[0]).filter((h) => !/^(app|lb|fn) /.test(h))
  assert.deepStrictEqual(called, ['q SendMessage', 'q SendMessage', 'hub Produce', 'hub Produce', 'q SendMessage'])
  const queues = result.action_results[0].result.queues
  assert.deepStrictEqual([queues.jobs.length, queues.plain.map((m) => m.Body)], [2, ['cg==']])
})

// Why: the other way code imports these names, and a session queue's trigger
test('names import straight from katta.azure, and a session queue is read in order', async () => {
  const fn = `
from katta.azure import FunctionApp, HttpRequest, HttpResponse, AuthLevel
app = FunctionApp(http_auth_level="ANONYMOUS")

@app.service_bus_queue_trigger(arg_name="m", queue_name="s", connection="X", is_sessions_enabled=True)
def step(m):
    logging.info("%s %s", m.session_id, m.get_body().decode())

@app.route(route="x")
def x(req: HttpRequest) -> HttpResponse:
    return HttpResponse("hi")
`
  const { trace, deliveries } = await world(fn, {
    parts: [az(K.queuePart('bus', 'queues:\n  s: {sessions: true}\n'), 'azure.service-bus')],
    app: drive(`    s = ServiceBusClient("ns", None).get_queue_sender("s")
    s.send_messages([ServiceBusMessage("1", session_id="a"), ServiceBusMessage("2", session_id="a")])
    return web.get("/x").text
`),
    calls: [go, { advance_ms: 1000 }],
  })
  assert.strictEqual(trace.response, 'hi')
  assert.deepStrictEqual(logs(deliveries), ['INFO: a 1', 'INFO: a 2'])
})

// Why: a Lambda-shaped file beside the library must run as it did
test('a handler(event, context) file that imports a client is not an app', async () => {
  const { trace } = await world('from katta.azure import QueueClient\ndef handler(event, context=None):\n    return {"statusCode": 200, "body": event["rawPath"]}\n', {
    app: drive('    return web.get("/x").text\n'),
  })
  assert.strictEqual(trace.response, '/x')
})

// ---- build and wiring findings ------------------------------------------------------------------------------------

const APP = 'app = func.FunctionApp()\n'
const T = (decorators, params = 'msg') => `${APP}\n${decorators}\ndef f(${params}):\n    pass\n`
const Q = '@app.queue_trigger(arg_name="msg", queue_name="jobs", connection="X")'
const BROKEN = [
  ['no trigger', T('@app.function_name(name="x")'), /does not have a trigger/],
  ['two triggers', T(`${Q}\n@app.timer_trigger(arg_name="t", schedule="0 * * * * *")`, 'msg, t'), /already registered/],
  ['a parameter without binding', T(Q, 'msg, extra'), /'extra' has no binding/],
  ['a binding without parameter', T(Q, 'other'), /no parameter of that name/],
  ['an output not annotated Out', T(`${Q}\n@app.queue_output(arg_name="o", queue_name="plain", connection="X")`, 'msg, o: str'), /func\.Out/],
  ['durable', T('@app.orchestration_trigger(context_name="msg")'), /Durable Functions are not available yet/],
  ['unknown generic', T(`${Q}\n@app.generic_output_binding(arg_name="o", type="signalR")`, 'msg, o'), /'signalR' is not available/],
  ['blob trigger', T('@app.blob_trigger(arg_name="msg", path="files/{name}", connection="X")'), /sends no events/],
  ['cosmos trigger', T('@app.cosmos_db_trigger(arg_name="msg", connection="X", database_name="d", container_name="c")'), /no change feed/],
  ['cosmos id alone', T('@app.route(route="a")\n@app.cosmos_db_input(arg_name="msg", connection="X", database_name="d", container_name="c", id="1")', 'req, msg'), /needs partition_key/],
  ['cosmos id and query', T('@app.route(route="a")\n@app.cosmos_db_input(arg_name="msg", connection="X", database_name="d", container_name="c", id="1", partition_key="1", sql_query="SELECT * FROM c")', 'req, msg'), /not both/],
  ['cosmos query syntax', T('@app.route(route="a")\n@app.cosmos_db_input(arg_name="msg", connection="X", database_name="d", container_name="c", sql_query="SELEC * FROM c")', 'req, msg'), /sql_query: Syntax error/],
  ['cosmos own parameter', T('@app.route(route="a")\n@app.cosmos_db_input(arg_name="msg", connection="X", database_name="d", container_name="c", sql_query="SELECT * FROM c WHERE c.a = @a")', 'req, msg'), /binding expressions/],
  ['one route twice', `${APP}@app.route(route="a/{x}")\ndef f(req):\n    pass\n@app.route(route="a/{y}")\ndef g(req):\n    pass\n`, /answer the route/],
  ['one queue twice', `${APP}${Q}\ndef f(msg):\n    pass\n${Q}\ndef g(msg):\n    pass\n`, /triggered by the queue 'jobs'/],
  ['one name twice', `${APP}@app.route(route="a")\ndef f(req):\n    pass\n@app.function_name(name="f")\n@app.route(route="b")\ndef g(req):\n    pass\n`, /names must be unique/],
  ['retry on a queue', T(`${Q}\n@app.retry(strategy="fixed_delay", max_retry_count="1", delay_interval="00:00:01")`), /retry policy/],
  ['app setting', T('@app.queue_trigger(arg_name="msg", queue_name="%NAME%", connection="X")'), /app setting/],
  ['other queue service', T('@app.service_bus_queue_trigger(arg_name="msg", queue_name="jobs", connection="X")'), /other Azure queue service/],
  ['seconds timer', T('@app.timer_trigger(arg_name="msg", schedule="*/10 * * * * *")'), /seconds field must be 0/],
  ['wrong annotation', T(Q, 'msg: func.HttpRequest'), /gives 'msg' a func\.QueueMessage/],
  ['run on startup', T('@app.timer_trigger(arg_name="msg", schedule="0 * * * * *", run_on_startup=True)'), /run_on_startup/],
  ['async', `${APP}@app.route(route="a")\nasync def f(req):\n    pass\n`, /async code is not available/],
]

// Why: a mistake in a decorator is told when built, with the file and the line
test('broken apps are build findings in plain words with file and line', async () => {
  for (const [what, code, words] of BROKEN) {
    const built = await design(code)
    assert.strictEqual(built.ok, false, what)
    assert.match(built.errors[0].message, words, what)
    assert.strictEqual(built.errors[0].file, 'fn.py', what)
    assert.ok(built.errors[0].line > 3, `${what} line ${built.errors[0].line}`)
  }
})

// Why: the drawing and the code must say the same thing, both ways
test('a trigger or binding without its arrow, and an arrow without its trigger, are wiring findings', async () => {
  const found = (built) => built.wiringFound.map((w) => w.message).join('\n')
  const noArrows = await design(LINKS, [['c', 'fn']])
  assert.deepStrictEqual([...new Set(noArrows.wiringFound.map((w) => `${w.arrow.from}>${w.arrow.to}`))].sort(), ['fn>q', 'fn>store', 'q>fn'])
  assert.ok(noArrows.wiringFound.every((w) => w.file === 'fn.py' && w.line > 3))
  const onlyHttp = await design(`${APP}@app.route(route="links")\ndef f(req):\n    pass\n`)
  assert.match(found(onlyHttp), /the arrow from q to fn: no queue_trigger/)
  const noHttp = await design(T(Q), [['c', 'fn'], ['q', 'fn']])
  assert.match(found(noHttp), /no function here has an HTTP trigger/)
  const nowhere = await design(T('@app.queue_trigger(arg_name="msg", queue_name="ghost", connection="X")'), [])
  assert.match(found(nowhere), /there is no queue 'ghost'/)
  const noSchedule = await design(T('@app.timer_trigger(arg_name="msg", schedule="0 0 * * * *")'), [])
  assert.match(found(noSchedule), /no schedule fires fn/)
})

// Why: two places saying when to run would let one be silently wrong
test('the scheduler part owns the time: a timer that says another is an error', async () => {
  const files = { 's.yaml': 'schedules:\n  nightly:\n    cron: "0 3 * * *"\n    target: fn\n' }
  const scheduler = [{ id: 's', kind: 'scheduler' }]
  const timer = (schedule) => design(T(`@app.timer_trigger(arg_name="msg", schedule="${schedule}")`), [['s', 'fn']], scheduler, files)
  const same = await timer('0 0 3 * * *')
  assert.deepStrictEqual([same.errors, same.wiringFound.filter((w) => w.file !== 'main.py')], [[], []])
  const other = await timer('0 0 4 * * *')
  assert.match(other.errors[0].message, /owns the time.*0 3 \* \* \*/)
})

// ---- coverage -----------------------------------------------------------------------------------------------------

// Why: copied code must find every decorator with its parameters, and one with no simulator must say so
test('every listed operation of azure-functions exists with its parameters; the unsupported say why', () => {
  const ops = LIST['azure.functions'].operations
  const answer = runtime.evalTrusted(`
import inspect, json
from katta.cloud.azure import functions
ops = json.loads(${JSON.stringify(JSON.stringify(ops))})
wrong = []
for op in ops:
    cls, method = op["name"].split(".")
    fn = getattr(functions.FunctionApp, method, None)
    if fn is None:
        wrong.append(op["name"] + " is missing")
        continue
    have = inspect.signature(fn).parameters
    for wanted in op.get("in", {}):
        p = have.get(wanted.lstrip("*"))
        if p is None and not any(q.kind == q.VAR_KEYWORD for q in have.values()):
            wrong.append(op["name"] + " does not take " + wanted)
[wrong, sorted(functions.UNSUPPORTED)]
`)
  assert.deepStrictEqual(answer[0], [])
  // copied code starts with the real import, so that line must say what to write
  const [refused] = runtime.parseFiles({ 'a.py': 'import azure.functions as func\n' })['a.py'].violations
  assert.match(refused.message, /from katta\.azure import functions as func/)
  const listed = new Set(ops.map((o) => o.name.split('.')[1]))
  assert.deepStrictEqual(answer[1].filter((name) => !listed.has(name)), [])
})
