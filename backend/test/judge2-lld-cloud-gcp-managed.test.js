// tests: `katta.gcp` for the managed services: the official lists, and that each Google client leaves the same state at
// the same cost as katta's own client of the part, with the service's main error. No cloud is called.
const { test, before } = require('node:test')
const assert = require('node:assert')
const K = require('./judge2LldKit')
const { coverage } = require('./judge2LldCloudKit')

let runtime
before(async () => { runtime = await K.getPythonRuntime() })

const drawn = (part, component) => ({ ...part, component })

// Why one function: every service's list is checked the same way; `extra` says how to reach what is not a class made
// with no arguments
function listed(ids, parts, extra = '') {
  coverage(runtime, { cloud: 'gcp', library: 'katta.gcp', file: 'from katta.gcp import exceptions', parts, finished: ids, prelude: `
EXTRA = {}
def find(service, cls):
    if cls in EXTRA:
        return EXTRA[cls]
    return next((m.__dict__[cls] for m in names.values() if hasattr(m, "__dict__") and cls in m.__dict__), None)
def make(service, cls):
    found = find(service, cls)
    return found() if isinstance(found, type) else found
${extra}
ERROR = names["exceptions"].GoogleAPICallError
` })
}

async function run(code, parts) {
  const { trace, result } = await K.runWorld({ code, parts })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return { response: trace.response, trace }
}

// The calls a run made and what they cost, for comparing the two clients
const cost = (trace) => trace.hops.map((h) => [h.part, h.operation, h.latency_us])

// The same handler written with katta's client and with Google's: same answer, same calls, same times
async function same(part, theirHead, ourHead) {
  const theirs = await run(theirHead, [part()])
  const ours = await run(ourHead, [part()])
  assert.deepStrictEqual(theirs.response, ours.response)
  assert.deepStrictEqual(cost(theirs.trace), cost(ours.trace))
}

const SECRETS = 'secrets:\n  db_password: sample-password\n  app_key: sample-key\n'
const vault = () => drawn(K.secretsPart('vault', SECRETS), 'gcp.secret-manager')

test('every listed Secret Manager operation exists or says where to set it', () => {
  listed(['gcp.secret-manager'], [vault()])
})

test('Secret Manager reads and adds versions as secrets_manager() does, at the same cost; a missing one is NotFound', async () => {
  await same(vault,
    `from katta.gcp import secretmanager\ndef handle():\n    c = secretmanager.SecretManagerServiceClient()\n    latest = c.secret_version_path("p", "db_password", "latest")\n    a = c.access_secret_version(name=latest).payload.data.decode()\n    c.add_secret_version(request={"parent": c.secret_path("p", "db_password"), "payload": {"data": b"two"}})\n    return [a, c.access_secret_version(request={"name": latest}).payload.data.decode()]`,
    `from katta import secrets_manager\ndef handle():\n    c = secrets_manager("vault")\n    a = c.get_secret_value(SecretId="db_password")["SecretString"]\n    c.put_secret_value(SecretId="db_password", SecretString="two")\n    return [a, c.get_secret_value(SecretId="db_password")["SecretString"]]`)
  const out = await run(`from katta.gcp import secretmanager, exceptions
def handle():
    c = secretmanager.SecretManagerServiceClient()
    base = "projects/p/secrets/app_key"
    made = c.add_secret_version(parent=base, payload=secretmanager.SecretPayload(data=b"next")).name
    first = c.access_secret_version(name=base + "/versions/1").payload.data.decode()
    listed = [v.name[-1] for v in c.list_secret_versions(parent=base)]
    names = [s.name.split("/")[-1] for s in c.list_secrets(parent="projects/p")]
    try:
        c.access_secret_version(name="projects/p/secrets/nope/versions/latest")
    except exceptions.NotFound as e:
        return [made[-1], first, listed, names, e.code]`, [vault()])
  assert.deepStrictEqual(out.response, ['2', 'sample-key', ['2', '1'], ['app_key', 'db_password'], 404])
})

const keys = () => drawn(K.secretsPart('keys', SECRETS), 'gcp.cloud-kms')

test('every listed Cloud KMS operation exists or says where to set it', () => {
  listed(['gcp.cloud-kms'], [keys()])
})

test('encrypt is one read of the store, as get_secret_value() is; another key or changed data does not open it', async () => {
  const theirs = await run(`from katta.gcp import kms\ndef handle():\n    c = kms.KeyManagementServiceClient()\n    c.encrypt(name=c.crypto_key_path("p", "global", "r", "app_key"), plaintext=b"x")`, [keys()])
  const ours = await run(`from katta import secrets_manager\ndef handle():\n    secrets_manager("keys").get_secret_value(SecretId="app_key")`, [drawn(K.secretsPart('keys', SECRETS), 'gcp.secret-manager')])
  // Why a Secret Manager part above: a KMS key cannot be read out, and both services take the same time for a call
  assert.deepStrictEqual(theirs.trace.hops.map((h) => [h.part, h.latency_us]), ours.trace.hops.map((h) => [h.part, h.latency_us]))
  const out = await run(`from katta.gcp import kms, exceptions
def handle():
    c = kms.KeyManagementServiceClient()
    key = c.crypto_key_path("p", "global", "r", "app_key")
    sealed = c.encrypt(request={"name": key, "plaintext": b"hello", "additional_authenticated_data": b"u1"})
    plain = c.decrypt(request={"name": key, "ciphertext": sealed.ciphertext, "additional_authenticated_data": b"u1"}).plaintext
    refused = []
    for name, aad in ((key, b"u2"), (c.crypto_key_path("p", "global", "r", "db_password"), b"u1")):
        try:
            c.decrypt(request={"name": name, "ciphertext": sealed.ciphertext, "additional_authenticated_data": aad})
        except exceptions.InvalidArgument as e:
            refused.append(e.code)
    version = key + "/cryptoKeyVersions/1"
    mac = c.mac_sign(name=version, data=b"m").mac
    return [sealed.name.endswith("cryptoKeyVersions/1"), plain.decode(), refused, c.mac_verify(name=version, data=b"m", mac=mac).success, len(c.generate_random_bytes(length_bytes=16).data)]`, [keys()])
  assert.deepStrictEqual(out.response, [true, 'hello', [400, 400], true, 16])
})

const lake = () => drawn(K.warehousePart('sales', 'CREATE TABLE events (name text, n int);'), 'gcp.bigquery')

test('every listed BigQuery operation exists or says where to set it', () => {
  listed(['gcp.bigquery'], [lake()], 'EXTRA["Client"] = names["bigquery"].Client')
})

test('BigQuery inserts and queries as warehouse() does, at the same cost; a bad row is reported, a missing table is NotFound', async () => {
  await same(lake,
    `from katta.gcp import bigquery\ndef handle():\n    c = bigquery.Client()\n    c.insert_rows_json("p.sales.events", [{"name": "a", "n": 1}, {"name": "b", "n": 2}])\n    cfg = bigquery.QueryJobConfig(query_parameters=[bigquery.ScalarQueryParameter("min", "INT64", 0)])\n    return [[r.name, r["n"]] for r in c.query("SELECT name, n FROM \`p.sales.events\` WHERE n > @min ORDER BY n", job_config=cfg).result()]`,
    `from katta import warehouse\ndef handle():\n    w = warehouse("sales")\n    w.load_rows("events", [{"name": "a", "n": 1}, {"name": "b", "n": 2}])\n    return [[r["name"], r["n"]] for r in w.query("SELECT name, n FROM events WHERE n > %s ORDER BY n", [0])]`)
  const out = await run(`from katta.gcp import bigquery, exceptions
def handle():
    c = bigquery.Client()
    bad = c.insert_rows_json("p.sales.events", [{"name": "a"}, {"nope": 1}])
    c.load_table_from_json([{"name": "x", "n": 3}], c.dataset("sales").table("events")).result()
    listed = c.query_and_wait("SELECT COUNT(*) AS n FROM sales.events WHERE name IN UNNEST(@names)", job_config=bigquery.QueryJobConfig(query_parameters=[bigquery.ArrayQueryParameter("names", "STRING", ["x", "a"])]))
    try:
        c.query("SELECT * FROM sales.nope").result()
    except exceptions.NotFound as e:
        return [[x["errors"][0]["reason"] for x in bad], [r.n for r in listed], e.code]`, [lake()])
  assert.deepStrictEqual(out.response, [['stopped', 'invalid'], [1], 404])
})

const sender = () => drawn(K.notificationPart('push'), 'gcp.firebase-cloud-messaging')
const users = () => drawn(K.identityPart('people'), 'gcp.firebase-authentication')

test('every listed Firebase operation exists or says where to set it', () => {
  for (const [ids, part] of [[['gcp.firebase-cloud-messaging'], sender], [['gcp.firebase-authentication', 'gcp.identity-platform'], users]]) {
    coverage(runtime, { cloud: 'gcp', library: 'katta.gcp', file: 'from katta.gcp import messaging', parts: [part()], finished: ids, prelude: `
MODULES = {"firebase_admin.messaging": names["messaging"], "firebase_admin.auth": names["firebase_admin"].auth}
def find(service, cls):
    return MODULES[cls]
def make(service, cls):
    return MODULES[cls]
ERROR = names["firebase_admin"].exceptions.FirebaseError
` })
  }
})

test('messaging sends as notify() does, at the same cost; a token that cannot be reached is UnregisteredError', async () => {
  await same(sender,
    `from katta.gcp import messaging\ndef handle():\n    messaging.send(messaging.Message(token="t1", notification=messaging.Notification(title="a", body="b")))\n    r = messaging.send_each([messaging.Message(token="t2", notification=messaging.Notification(body="c"))])\n    return r.success_count`,
    `from katta import notify\ndef handle():\n    c = notify("push")\n    c.send_push("t1", "b", title="a")\n    return len(c.send_batch([{"channel": "push", "to": "t2", "body": "c"}])["Successful"])`)
  const code = `from katta.gcp import firebase_admin, messaging\ndef handle():\n    try:\n        messaging.send(messaging.Message(token="gone", data={"a": "1"}))\n    except messaging.UnregisteredError as e:\n        return [e.code, isinstance(e, firebase_admin.exceptions.NotFoundError)]`
  const { traces } = await K.runWorld({ code, parts: [sender()], calls: [{ module: 'app', function: 'handle', actions: [{ part: 'push', action: 'unreachable', args: { to: 'gone' } }] }] })
  assert.deepStrictEqual(traces[0].response, ['NOT_FOUND', true])
})

test('verify_id_token asks the pool once, as identity().get_user does; users are Firebase\'s', async () => {
  const sign = `from katta import identity\ndef token():\n    p = identity("people")\n    p.sign_up("asha", "sample-password")\n    return p.initiate_auth("USER_PASSWORD_AUTH", {"USERNAME": "asha", "PASSWORD": "sample-password"})["AuthenticationResult"]["AccessToken"]\n`
  const theirs = await run(`${sign}from katta.gcp.firebase_admin import auth\ndef handle():\n    t = token()\n    a = auth.verify_id_token(t)["uid"]\n    auth.revoke_refresh_tokens("asha")\n    still = auth.verify_id_token(t)["uid"]\n    try:\n        auth.verify_id_token(t, check_revoked=True)\n    except auth.RevokedIdTokenError:\n        return [a, still, "revoked"]`, [users()])
  assert.deepStrictEqual(theirs.response, ['asha', 'asha', 'revoked'])
  const out = await run(`from katta.gcp.firebase_admin import auth\ndef handle():\n    u = auth.create_user(uid="u1", email="a@b.co")\n    auth.set_custom_user_claims("u1", {"admin": True})\n    try:\n        auth.create_user(email="a@b.co")\n    except auth.EmailAlreadyExistsError:\n        taken = True\n    got = auth.update_user("u1", display_name="A")\n    auth.delete_user("u1")\n    try:\n        auth.get_user("u1")\n    except auth.UserNotFoundError:\n        return [u.uid, taken, got.display_name, got.custom_claims]`, [users()])
  assert.deepStrictEqual(out.response, ['u1', true, 'A', { admin: true }])
})

const flow = () => drawn(K.workflowPart('orders', 'StartAt: Done\nStates:\n  Done: {Type: Pass, End: true}\n'), 'gcp.workflows')

test('every listed Workflows operation exists or says where to set it', () => {
  listed(['gcp.workflows'], [flow()])
})

test('an execution is the run workflow() starts, read back with its result; an unknown one is NotFound', async () => {
  const theirs = await run(`from katta.gcp import executions_v1\ndef handle():\n    c = executions_v1.ExecutionsClient()\n    made = c.create_execution(parent=c.workflow_path("p", "l", "orders"), execution={"argument": '{"a":1}'})\n    got = c.get_execution(name=made.name)\n    return [got.state.name, got.result]`, [flow()])
  const ours = await run(`from katta import workflow\ndef handle():\n    w = workflow("orders")\n    got = w.describe_execution(executionArn=w.start_execution(input='{"a":1}')["executionArn"])\n    return [got["status"], got["output"]]`, [flow()])
  assert.deepStrictEqual(theirs.response, ours.response)
  assert.deepStrictEqual(cost(theirs.trace), cost(ours.trace))
  const out = await run(`from katta.gcp import executions_v1, exceptions\ndef handle():\n    c = executions_v1.ExecutionsClient()\n    base = c.workflow_path("p", "l", "orders")\n    made = c.create_execution(parent=base, execution=executions_v1.Execution())\n    states = [c.cancel_execution(name=made.name).state.name, len(list(c.list_executions(parent=base)))]\n    try:\n        c.get_execution(name=base + "/executions/nope")\n    except exceptions.NotFound as e:\n        return [states, e.code]`, [flow()])
  assert.deepStrictEqual(out.response, [['SUCCEEDED', 1], 404])
})

const brain = (file = 'answers:\n  - {contains: refund, text: Five days.}\ndefault_answer: I do not know.\n') => drawn(K.mlPart('brain', file), 'gcp.gemini-enterprise-agent-platform')

test('every listed Gemini and prediction operation exists or says where to set it', () => {
  coverage(runtime, { cloud: 'gcp', library: 'katta.gcp', file: 'from katta.gcp import genai', parts: [brain()], finished: ['gcp.gemini-enterprise-agent-platform'], prelude: `
client = names["genai"].Client(vertexai=True)
chat = client.chats.create(model="brain")
OBJECTS = {"Models": client.models, "Chats": client.chats, "Chat": chat, "Batches": client.batches, "Caches": client.caches,
           "Files": client.files, "Tunings": client.tunings}
def find(service, cls):
    return type(OBJECTS[cls]) if cls in OBJECTS else names["aiplatform_v1"].PredictionServiceClient
def make(service, cls):
    return OBJECTS.get(cls) or find(service, cls)()
ERROR = (names["genai"].errors.APIError, names["exceptions"].GoogleAPICallError)
` })
})

test('generate_content answers as ml_model().generate does, at the same cost; over the quota is a 429', async () => {
  await same(brain,
    `from katta.gcp import genai\ndef handle():\n    r = genai.Client(vertexai=True, project="p", location="l").models.generate_content(model="gemini", contents="a refund please")\n    return [r.text, r.usage_metadata.total_token_count]`,
    `from katta import ml_model\ndef handle():\n    r = ml_model("brain").generate("a refund please")\n    return [r["text"], r["usage"]["totalTokens"]]`)
  const out = await run(`from katta.gcp import genai, aiplatform_v1
from katta.gcp.genai import types, errors
def handle():
    c = genai.Client(vertexai=True)
    chat = c.chats.create(model="gemini", config=types.GenerateContentConfig(system_instruction="Be short.", max_output_tokens=2))
    cut = chat.send_message("refund?")
    p = aiplatform_v1.PredictionServiceClient()
    scored = p.predict(endpoint=p.endpoint_path("p", "l", "brain"), instances=[{"age": 1}]).predictions
    try:
        for i in range(5):
            c.models.generate_content(model="gemini", contents="hello")
    except errors.ClientError as e:
        return [cut.text, cut.candidates[0].finish_reason == "MAX_TOKENS", len(chat.get_history()), scored, e.code]`, [brain('answers:\n  - {contains: refund, text: Five days it takes.}\nrequests_per_minute: 4\ndefault_prediction: 0.5\n')])
  assert.deepStrictEqual(out.response, ['Five day', true, 2, [0.5], 429])
})

const ops = () => drawn(K.monitoringPart('obs', 'alarms:\n  many: {metric: orders, above: 1}\n'), 'gcp.cloud-monitoring')
// Why two parts: Cloud Monitoring holds no log entries, so lines go to a Cloud Logging part beside it
const logged = () => drawn(K.monitoringPart('lines'), 'gcp.cloud-logging')

test('every listed Logging, Monitoring and Trace operation exists or says where to set it', () => {
  listed(['gcp.cloud-logging'], [ops()], 'EXTRA["Client"] = names["logging"].Client\nEXTRA["Logger"] = names["logging"].Logger\ndef make(service, cls):\n    return names["logging"].Logger("a") if cls == "Logger" else find(service, cls)()')
  listed(['gcp.cloud-monitoring'], [ops()])
  listed(['gcp.cloud-trace'], [ops()], 'class _Both:\n    pass\nfor _n in ("batch_write_spans", "create_span"):\n    setattr(_Both, _n, getattr(names["trace_v2"].TraceServiceClient, _n))\nfor _n in ("get_trace", "list_traces", "patch_traces"):\n    setattr(_Both, _n, getattr(names["trace_v1"].TraceServiceClient, _n))\nEXTRA["TraceServiceClient"] = _Both')
})

test('a log line and a time series cost what monitoring() writes do, and are read back', async () => {
  // Why its own pair: same() draws one part, and katta's client must write to the same two parts as Google's
  const [theirs, mine] = [`from katta.gcp import logging, monitoring_v3\ndef handle():\n    logging.Client().logger("app").log_text("x", severity="INFO")\n    monitoring_v3.MetricServiceClient().create_time_series(name="projects/p", time_series=[{"metric": {"type": "custom.googleapis.com/orders"}, "points": [{"value": {"int64_value": 2}}]}])`,
    `from katta import monitoring\ndef handle():\n    monitoring("lines").log("x")\n    monitoring("obs").gauge("orders", 2)`]
  const [a, b] = [await run(theirs, [ops(), logged()]), await run(mine, [ops(), logged()])]
  assert.deepStrictEqual(a.response, b.response)
  assert.deepStrictEqual(cost(a.trace), cost(b.trace))
  const out = await run(`import time
from katta.gcp import logging, monitoring_v3, exceptions
def handle():
    log = logging.Client().logger("app")
    with log.batch() as b:
        b.log_text("a", severity="ERROR")
        b.log_struct({"k": 1})
    log.log_text("c", severity="CRITICAL")
    client = monitoring_v3.MetricServiceClient()
    series = monitoring_v3.TimeSeries()
    series.metric.type = "custom.googleapis.com/orders"
    series.points = [monitoring_v3.Point({"value": {"double_value": 5}})]
    client.create_time_series(name="projects/p", time_series=[series])
    now = int(time.time())
    got = client.list_time_series(name="projects/p", filter='metric.type = "custom.googleapis.com/orders"', interval={"start_time": {"seconds": now - 60}, "end_time": {"seconds": now + 1}})
    values = [p.value.double_value for s in got for p in s.points]
    try:
        client.create_time_series(name="projects/p", time_series=[])
    except exceptions.InvalidArgument as e:
        return [[x.payload for x in log.list_entries(filter_="severity>=ERROR")], values, e.code]`, [ops(), logged()])
  assert.deepStrictEqual(out.response, [['a', 'c'], [5], 400])
})

const vectors = () => drawn(K.vectorPart('vecs', 'collections:\n  articles: {dimension: 3, metric: cosine}\n'), 'gcp.vector-search')

test('every listed Vector Search operation exists or says where to set it', () => {
  listed(['gcp.vector-search'], [vectors()])
})

test('upsert and find_neighbors are the calls vector() makes; restricts filter; a wrong dimension is InvalidArgument', async () => {
  await same(vectors,
    `from katta.gcp import aiplatform_v1\ndef handle():\n    aiplatform_v1.IndexServiceClient().upsert_datapoints(request={"index": "projects/p/locations/l/indexes/articles", "datapoints": [{"datapoint_id": "a", "feature_vector": [1, 0, 0]}]})\n    r = aiplatform_v1.MatchServiceClient().find_neighbors(request={"deployed_index_id": "articles", "queries": [{"datapoint": {"feature_vector": [1, 0, 0]}}]})\n    return [n.datapoint.datapoint_id for n in r.nearest_neighbors[0].neighbors]`,
    `from katta import vector\ndef handle():\n    i = vector("vecs").Index("articles")\n    i.upsert([("a", [1.0, 0.0, 0.0])])\n    r = i.query(vector=[1.0, 0.0, 0.0], top_k=10)\n    return [m["id"] for m in r.matches]`)
  const out = await run(`from katta.gcp import aiplatform_v1, exceptions
def handle():
    index, match = aiplatform_v1.IndexServiceClient(), aiplatform_v1.MatchServiceClient()
    index.upsert_datapoints(request={"index": "indexes/1", "datapoints": [
        {"datapoint_id": "a", "feature_vector": [1, 0, 0], "restricts": [{"namespace": "lang", "allow_list": ["en"]}], "numeric_restricts": [{"namespace": "year", "value_int": 2020}]},
        {"datapoint_id": "b", "feature_vector": [0, 1, 0], "restricts": [{"namespace": "lang", "allow_list": ["fr"]}]}]})
    query = {"datapoint": {"datapoint_id": "b", "restricts": [{"namespace": "lang", "allow_list": ["en"]}], "numeric_restricts": [{"namespace": "year", "value_int": 2019, "op": "GREATER"}]}, "neighbor_count": 5}
    found = match.find_neighbors(request={"deployed_index_id": "d", "queries": [query], "return_full_datapoint": True}).nearest_neighbors[0]
    near = [(n.datapoint.datapoint_id, n.distance, n.datapoint.numeric_restricts[0].value_int) for n in found.neighbors]
    index.remove_datapoints(request={"index": "indexes/1", "datapoint_ids": ["a"]})
    left = [d.datapoint_id for d in match.read_index_datapoints(request={"deployed_index_id": "d", "ids": ["a", "b"]}).datapoints]
    try:
        index.upsert_datapoints(request={"index": "indexes/1", "datapoints": [{"datapoint_id": "c", "feature_vector": [1]}]})
    except exceptions.InvalidArgument as e:
        return [near, left, e.code]`, [vectors()])
  assert.deepStrictEqual(out.response, [[['a', 1, 2020]], ['b'], 400])
})

const social = () => drawn(K.graphPart('social'), 'gcp.spanner-graph')

test('every listed Spanner Graph operation exists or says where to set it', () => {
  listed(['gcp.spanner-graph'], [social()], `
_db = names["spanner"].Client().instance("main").database("social")
_made = {"Database": _db, "Batch": _db.session().batch(), "Transaction": _db.session().transaction(), "Snapshot": _db.session().snapshot(), "Client": names["spanner"].Client(), "Instance": names["spanner"].Client().instance("main")}
def find(service, cls):
    return _made[cls]
def make(service, cls):
    return _made[cls]
`)
})

test('a GQL query reads what graph() wrote, at the cost of one statement; what Cypher would answer differently is refused', async () => {
  const code = `from katta import graph
from katta.gcp import spanner, exceptions
def handle():
    graph("social").session().run("CREATE (:Person {id: 'a'})-[:KNOWS]->(:Person {id: 'b'})-[:KNOWS]->(:Person {id: 'c'})")
    db = spanner.Client().instance("main").database("social")
    def ask(sql, **params):
        with db.snapshot() as s:
            return list(s.execute_sql(sql, params=params or None))
    out = [ask("GRAPH G MATCH (p:Person {id: @id})-[:KNOWS]->(x)-[:KNOWS]->(y) WHERE y.id != 'a' RETURN x.id, y.id", id="a")]
    for bad in ["GRAPH G MATCH (a)-[:KNOWS]->(b)<-[:KNOWS]-(c) RETURN c.id", "GRAPH G MATCH (a)-[:KNOWS]->{1,3}(b) RETURN b.id",
                "GRAPH G CREATE (a:Person) RETURN a.id", "GRAPH G MATCH (a) RETURN a", "SELECT 1"]:
        try:
            ask(bad)
        except (exceptions.InvalidArgument, exceptions.FailedPrecondition) as e:
            out.append(e.code)
    return out`
  const out = await run(code, [social()])
  assert.deepStrictEqual(out.response, [[['b', 'c']], 400, 400, 400, 400, 400])
  await same(social,
    `from katta.gcp import spanner\ndef handle():\n    with spanner.Client().instance("m").database("social").snapshot() as s:\n        return list(s.execute_sql("GRAPH G MATCH (p:Person) RETURN p.id"))`,
    `from katta import graph\ndef handle():\n    return [r.values() for r in graph("social").session().run("MATCH (p:Person) RETURN p.id")]`)
})
