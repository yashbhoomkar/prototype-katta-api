// tests: `katta.azure` for the managed services: the official lists, and that each Azure client leaves the same state at
// the same cost as katta's own client of the part, with the service's main error. No cloud is called.
const { test, before } = require('node:test')
const assert = require('node:assert')
const K = require('./judge2LldKit')
const { coverage } = require('./judge2LldCloudKit')

let runtime
before(async () => { runtime = await K.getPythonRuntime() })

const drawn = (part, component) => ({ ...part, component })

// Why one function: every service's list is checked the same way; a class that is not exported under its own name is
// reached through EXTRA
function listed(ids, parts, extra = '') {
  coverage(runtime, { cloud: 'azure', library: 'katta.azure', file: 'from katta.azure import SecretClient', parts, finished: ids, prelude: `
EXTRA = {}
def find(service, cls):
    return EXTRA.get(cls) or names.get(cls)
def make(service, cls):
    found = find(service, cls)
    return found("https://account.example.net", names["DefaultAzureCredential"]()) if isinstance(found, type) else found
${extra}
ERROR = names["AzureError"]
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

// The same handler written with katta's client and with Azure's: same answer, same calls, same times
async function same(part, theirHead, ourHead) {
  const theirs = await run(theirHead, [part()])
  const ours = await run(ourHead, [part()])
  assert.deepStrictEqual(theirs.response, ours.response)
  assert.deepStrictEqual(cost(theirs.trace), cost(ours.trace))
}

const SECRETS = 'secrets:\n  db_password: sample-password\n  app_key: sample-key\n'
const vault = () => drawn(K.secretsPart('vault', SECRETS), 'azure.key-vault')

test('every listed Key Vault operation exists or says where to set it', () => {
  listed(['azure.key-vault'], [vault()])
})

test('SecretClient reads and writes as secrets_manager() does, at the same cost, and a missing secret is a 404', async () => {
  await same(vault,
    `from katta.azure import SecretClient, DefaultAzureCredential\ndef handle():\n    c = SecretClient("https://v.vault.azure.net", DefaultAzureCredential())\n    a = c.get_secret("db_password").value\n    c.set_secret("db_password", "two")\n    return [a, c.get_secret("db_password").value]`,
    `from katta import secrets_manager\ndef handle():\n    c = secrets_manager("vault")\n    a = c.get_secret_value(SecretId="db_password")["SecretString"]\n    c.put_secret_value(SecretId="db_password", SecretString="two")\n    return [a, c.get_secret_value(SecretId="db_password")["SecretString"]]`)
  const out = await run(`from katta.azure import SecretClient, ResourceNotFoundError\ndef handle():\n    try:\n        SecretClient("https://v.vault.azure.net", None).get_secret("nope")\n    except ResourceNotFoundError as e:\n        return [e.status_code, e.error_code]`, [vault()])
  assert.deepStrictEqual(out.response, [404, 'SecretNotFound'])
})

test('a Key Vault key opens only its own ciphertext', async () => {
  const out = await run(`import hashlib
from katta.azure import KeyClient, CryptographyClient, EncryptionAlgorithm, SignatureAlgorithm, HttpResponseError
def handle():
    keys = KeyClient("https://v.vault.azure.net", None)
    c = keys.get_cryptography_client("app_key")
    sealed = c.encrypt(EncryptionAlgorithm.rsa_oaep_256, b"hello").ciphertext
    other = CryptographyClient(keys.get_key("db_password"), None)
    try:
        other.decrypt(EncryptionAlgorithm.rsa_oaep_256, sealed)
        bad = "opened"
    except HttpResponseError as e:
        bad = e.status_code
    digest = hashlib.sha256(b"m").digest()
    signed = c.sign(SignatureAlgorithm.rs256, digest).signature
    return [c.decrypt(EncryptionAlgorithm.rsa_oaep_256, sealed).plaintext.decode(), bad, c.verify(SignatureAlgorithm.rs256, digest, signed).is_valid]`, [vault()])
  assert.deepStrictEqual(out.response, ['hello', 400, true])
})

const model = () => drawn(K.mlPart('brain', 'answers:\n  - {contains: refund, text: Five days.}\ndefault_answer: I do not know.\n'), 'azure.foundry')

test('every listed Foundry operation exists or says where to set it', () => {
  listed(['azure.foundry'], [model()], `
_p = names["AIProjectClient"]("https://brain.services.ai.azure.com/api/projects/p", None)
for _g in ("agents", "agent_insight_monitors", "connections", "datasets", "deployments", "evaluation_rules", "evaluators", "indexes", "skills", "telemetry", "toolboxes"):
    EXTRA[_g] = getattr(_p, _g)`)
})

test('the openai and inference clients ask as ml_model() does, at the same cost, and too many tokens are a 429', async () => {
  await same(model,
    `from katta.azure import OpenAI\ndef handle():\n    c = OpenAI(api_key="k", base_url="https://brain.openai.azure.com/openai/v1/")\n    r = c.responses.create(model="chat", input="a refund please")\n    return [r.output_text, r.usage.total_tokens]`,
    `from katta import ml_model\ndef handle():\n    r = ml_model("brain").generate("a refund please")\n    return [r["text"], r["usage"]["totalTokens"]]`)
  const out = await run(`from katta.azure import AzureOpenAI, ChatCompletionsClient, UserMessage, SystemMessage, RateLimitError
def handle():
    c = ChatCompletionsClient("https://brain.services.ai.azure.com/models", None)
    said = c.complete(messages=[SystemMessage("Be short."), UserMessage("refund?")]).choices[0].message.content
    o = AzureOpenAI(azure_endpoint="https://brain.openai.azure.com", api_key="k", api_version="2025-01-01")
    try:
        for i in range(5):
            o.chat.completions.create(model="d", messages=[{"role": "user", "content": "hello there my friend"}])
    except RateLimitError as e:
        return [said, e.status_code]`, [drawn(K.mlPart('brain', 'answers:\n  - {contains: refund, text: Five days.}\nrequests_per_minute: 3\n'), 'azure.foundry')])
  assert.deepStrictEqual(out.response, ['Five days.', 429])
})

const gateway = () => drawn(K.realtimePart('live'), 'azure.web-pubsub')

test('every listed Web PubSub operation exists', () => {
  listed(['azure.web-pubsub'], [gateway()])
})

test('WebPubSubServiceClient sends as realtime() does, at the same cost, and a connection that is gone is a 404', async () => {
  await same(gateway,
    `from katta.azure import WebPubSubServiceClient\ndef handle():\n    c = WebPubSubServiceClient("https://live.webpubsub.azure.com", hub="h", credential=None)\n    c.send_to_all("a")\n    c.send_to_group("g", {"n": 1})\n    c.send_to_user("u", "b")\n    return c.connection_exists("x")`,
    `from katta import realtime\ndef handle():\n    c = realtime("live")\n    c.send_to_all("a")\n    c.send_to_group("g", {"n": 1})\n    c.send_to_user("u", "b")\n    return c.connection_exists("x")`)
  const out = await run(`from katta.azure import WebPubSubServiceClient, ResourceNotFoundError\ndef handle():\n    c = WebPubSubServiceClient.from_connection_string("Endpoint=https://live.webpubsub.azure.com;AccessKey=k", hub="h")\n    c.add_user_to_group("g", "u")\n    c.close_all_connections()\n    try:\n        c.add_connection_to_group("g", "gone")\n    except ResourceNotFoundError as e:\n        return [c.group_exists("g"), e.status_code]`, [gateway()])
  assert.deepStrictEqual(out.response, [false, 404])
})

const sender = () => drawn(K.notificationPart('mail'), 'azure.communication-services')

test('every listed Communication Services operation exists or says where to set it', () => {
  listed(['azure.communication-services'], [sender()])
})

test('EmailClient and SmsClient send as notify() does, at the same cost; a bad number is reported, not raised', async () => {
  await same(sender,
    `from katta.azure import EmailClient, SmsClient\ndef handle():\n    EmailClient("https://mail.communication.azure.com", None).begin_send({"senderAddress": "a@b.co", "recipients": {"to": [{"address": "c@d.co"}]}, "content": {"subject": "s", "plainText": "t"}}).result()\n    SmsClient.from_connection_string("endpoint=https://mail.communication.azure.com;accesskey=k").send("+14155550100", "+14155550101", "x")\n    return 1`,
    `from katta import notify\ndef handle():\n    c = notify("mail")\n    c.send_email("c@d.co", "s", "t")\n    c.send_sms("+14155550101", "x")\n    return 1`)
  const out = await run(`from katta.azure import SmsClient\ndef handle():\n    r = SmsClient("https://mail.communication.azure.com", None).send("+14155550100", ["+14155550101", "nope"], "x")\n    one = SmsClient("https://mail.communication.azure.com", None).send("+14155550100", "bad", "x")\n    return [r[0].successful, r[1].successful, one[0].http_status_code]`, [sender()])
  assert.deepStrictEqual(out.response, [true, false, 400])
})

const logs = () => drawn(K.monitoringPart('obs'), 'azure.monitor')

test('every listed Azure Monitor operation exists', () => {
  listed(['azure.monitor'], [logs()])
})

test('rows uploaded are queried with KQL, one upload costs what one log line does, and an unknown table is a 400', async () => {
  const theirs = await run(`from katta.azure import LogsIngestionClient\ndef handle():\n    LogsIngestionClient("https://obs.ingest.monitor.azure.com", None).upload("r", "Custom-E_CL", [{"a": 1}])`, [logs()])
  const ours = await run(`from katta import monitoring\ndef handle():\n    monitoring("obs").log("x")`, [logs()])
  assert.deepStrictEqual(theirs.trace.hops.map((h) => [h.part, h.latency_us]), ours.trace.hops.map((h) => [h.part, h.latency_us]))
  const out = await run(`from datetime import timedelta
from katta.azure import LogsIngestionClient, LogsQueryClient, HttpResponseError
def handle():
    LogsIngestionClient("https://obs.ingest.monitor.azure.com", None).upload("r", "Custom-E_CL", [{"k": "a", "n": 1}, {"k": "a", "n": 3}, {"k": "b", "n": 5}])
    q = LogsQueryClient(None)
    table = q.query_workspace("obs", "E_CL | where TimeGenerated > ago(1h) and n > 0 | summarize total=sum(n), count() by k | order by total desc", timespan=timedelta(days=1)).tables[0]
    try:
        q.query_workspace("obs", "Nope | count", timespan=None)
    except HttpResponseError as e:
        return [table.columns, [list(r) for r in table.rows], e.status_code]`, [logs()])
  assert.deepStrictEqual(out.response, [['k', 'total', 'count_'], [['b', 5, 1], ['a', 4, 2]], 400])
})

const series = () => drawn(K.timeseriesPart('tsdb', 'buckets:\n  metrics: {retention: 30d}\n'), 'azure.data-explorer')

test('every listed Data Explorer operation exists or says where to set it', () => {
  listed(['azure.data-explorer'], [series()])
})

test('a KQL query reads what timeseries() wrote, at the cost of its query, and bad KQL is refused', async () => {
  const write = `    t = timeseries("tsdb")\n    t.write("metrics", [Point("cpu").tag("host", "a").field("value", 2), Point("cpu").tag("host", "b").field("value", 6)])\n`
  const theirs = await run(`from katta import timeseries, Point\nfrom katta.azure import KustoClient, KustoConnectionStringBuilder\ndef handle():\n${write}    c = KustoClient(KustoConnectionStringBuilder.with_az_cli_authentication("https://tsdb.kusto.windows.net"))\n    return [[r["host"], r["total"]] for r in c.execute("metrics", "cpu | where value > 1 | summarize total=sum(value) by host | order by total desc").primary_results[0]]`, [series()])
  const ours = await run(`from katta import timeseries, Point\ndef handle():\n${write}    return [[r["host"], r.get_value()] for r in timeseries("tsdb").query("metrics", "cpu", "-1h", fn="sum")][::-1]`, [series()])
  assert.deepStrictEqual(theirs.response, [['b', 6], ['a', 2]])
  assert.deepStrictEqual(ours.response, theirs.response)
  assert.deepStrictEqual(cost(theirs.trace), cost(ours.trace))
  const out = await run(`from katta.azure import KustoClient, KustoServiceError\ndef handle():\n    try:\n        KustoClient("https://tsdb.kusto.windows.net").execute("metrics", "cpu | join other on host")\n    except KustoServiceError as e:\n        return e.status_code`, [series()])
  assert.strictEqual(out.response, 400)
})

// Why: a misspelt table must not look like a table with no data
test('a table the database does not have is a semantic error; one whose points expired is empty', async () => {
  const out = await run(`from datetime import datetime, timedelta, timezone
import time
from katta import timeseries, Point
from katta.azure import KustoClient, KustoServiceError
def handle():
    c = KustoClient("https://tsdb.kusto.windows.net")
    timeseries("tsdb").write("metrics", Point("cpu").tag("host", "a").field("value", 1))
    time.sleep(5)
    empty = list(c.execute("metrics", "cpu | where host == 'a' and value > 0").primary_results[0])
    try:
        c.execute("metrics", "cpuu | count")
    except KustoServiceError as e:
        return [len(empty), e.status_code, "SEM0100" in str(e) and "'cpuu'" in str(e)]`, [drawn(K.timeseriesPart('tsdb', 'buckets:\n  metrics: {retention: 2s}\n'), 'azure.data-explorer')])
  assert.deepStrictEqual(out.response, [0, 400, true])
})

const pool = () => drawn(K.warehousePart('dw', 'CREATE TABLE events (name text, n int);'), 'azure.synapse-analytics')

test('pyodbc loads and reads as warehouse() does, at the same cost; uncommitted rows are lost; a bad table raises', async () => {
  const open = `pyodbc.connect("Driver={ODBC Driver 18 for SQL Server};Server=tcp:dw.sql.azuresynapse.net,1433;Database=p")`
  const theirs = await run(`from katta.azure import pyodbc\ndef handle():\n    conn = ${open}\n    cur = conn.cursor()\n    cur.executemany("INSERT INTO events (name, n) VALUES (?, ?)", [("a", 1), ("b", 2)])\n    conn.commit()\n    cur.execute("INSERT INTO events (name, n) VALUES ('lost', 9)")\n    conn.close()\n    return [[r.name, r[1]] for r in ${open}.cursor().execute("SELECT TOP 5 name, n FROM events WHERE n > ? ORDER BY n", 0).fetchall()]`, [pool()])
  const ours = await run(`from katta import warehouse\ndef handle():\n    w = warehouse("dw")\n    w.load_rows("events", [{"name": "a", "n": 1}, {"name": "b", "n": 2}])\n    return [[r["name"], r["n"]] for r in w.query("SELECT name, n FROM events WHERE n > %s ORDER BY n LIMIT 5", [0])]`, [pool()])
  assert.deepStrictEqual(theirs.response, ours.response)
  assert.deepStrictEqual(cost(theirs.trace), cost(ours.trace))
  const out = await run(`from katta.azure import pyodbc\ndef handle():\n    try:\n        ${open}.execute("SELECT * FROM nope")\n    except pyodbc.ProgrammingError as e:\n        return e.args[0]`, [pool()])
  assert.strictEqual(out.response, '42000')
})

const share = () => drawn(K.filesPart('media'), 'azure.files')

test('every listed Azure Files operation exists or says where to set it', () => {
  listed(['azure.files'], [share()], `
def make(service, cls):
    extra = {"ShareDirectoryClient": ("s", "d"), "ShareFileClient": ("s", "f"), "ShareClient": ("s",), "ShareLeaseClient": ()}.get(cls)
    if cls == "ShareLeaseClient":
        return names[cls](None)
    return names[cls]("https://a.example.net", *(extra or ()))`)
})

test('the file share client writes, reads and renames as files() does, and a missing file is a 404', async () => {
  const theirs = await run(`from katta.azure import ShareClient\ndef handle():\n    s = ShareClient("https://a.file.core.windows.net", "media")\n    s.get_file_client("a").upload_file("hi")\n    s.get_file_client("a").rename_file("b")\n    return s.get_file_client("b").download_file().readall().decode()`, [share()])
  const ours = await run(`from katta import files\ndef handle():\n    f = files("media")\n    with f.open("a", "wb") as out:\n        out.write(b"hi")\n    f.rename("a", "b")\n    return f.open("b", "rb").read().decode()`, [share()])
  assert.deepStrictEqual(theirs.response, ours.response)
  assert.deepStrictEqual(cost(theirs.trace), cost(ours.trace))
  const out = await run(`from katta.azure import ShareClient, ResourceNotFoundError, HttpResponseError\ndef handle():\n    s = ShareClient("https://a.file.core.windows.net", "media")\n    f = s.get_file_client("x")\n    f.upload_file(b"1")\n    lease = f.acquire_lease()\n    try:\n        f.upload_file(b"2")\n    except HttpResponseError as e:\n        held = e.status_code\n    f.upload_file(b"3", lease=lease)\n    s.create_directory("d").upload_file("y", b"abc", metadata={"k": "v"})\n    listing = [(i["name"], i["size"]) for i in s.list_directories_and_files("d")]\n    try:\n        s.get_file_client("nope").delete_file()\n    except ResourceNotFoundError as e:\n        return [held, f.download_file().readall().decode(), listing, e.status_code]`, [share()])
  assert.deepStrictEqual(out.response, [412, '3', [['y', 3]], 404])
})

const flow = () => drawn(K.workflowPart('orders', 'StartAt: Done\nStates:\n  Done: {Type: Pass, End: true}\n'), 'azure.logic-apps')

test('every listed Logic Apps operation exists or says where to set it', () => {
  listed(['azure.logic-apps'], [flow()], `
_client = names["LogicManagementClient"](names["DefaultAzureCredential"](), "s")
for group in _client.__slots__:
    EXTRA[group] = getattr(_client, group)`)
})

test('a trigger run is the run workflow() starts, read back with its actions, and an unknown run is a 404', async () => {
  const theirs = await run(`from katta.azure import LogicManagementClient, DefaultAzureCredential\ndef handle():\n    c = LogicManagementClient(DefaultAzureCredential(), "s")\n    c.workflow_triggers.run("g", "orders", "manual")\n    return [r.status for r in c.workflow_runs.list("g", "orders")]`, [flow()])
  const ours = await run(`from katta import workflow\ndef handle():\n    workflow("orders").start_execution()\n    return ["Succeeded"]`, [flow()])
  assert.deepStrictEqual(theirs.response, ['Succeeded'])
  assert.deepStrictEqual(cost(theirs.trace).slice(0, 1), cost(ours.trace).slice(0, 1))
  const out = await run(`from katta.azure import LogicManagementClient, DefaultAzureCredential, ResourceNotFoundError\ndef handle():\n    c = LogicManagementClient(DefaultAzureCredential(), "s")\n    c.workflow_triggers.run("g", "orders", "manual")\n    actions = [(a.name, a.status) for a in c.workflow_run_actions.list("g", "orders", "execution-1")]\n    try:\n        c.workflow_runs.get("g", "orders", "nope")\n    except ResourceNotFoundError as e:\n        return [actions, e.status_code]`, [flow()])
  assert.deepStrictEqual(out.response, [[['Done', 'Succeeded']], 404])
})
