// tests: the faults of the second review of the managed parts and cloud libraries. One test each, so that a fault that
// comes back is named. No cloud is called.
const { test, before } = require('node:test')
const assert = require('node:assert')
const K = require('./judge2LldKit')
const { buildDesign } = require('../judge2/lld/build/build')

let runtime
before(async () => { runtime = await K.getPythonRuntime() })

const drawn = (part, component) => ({ ...part, component })

// Why one helper: every run test wants the handler's answer and no error on the way
async function answer(code, parts, more = {}) {
  const { trace, result } = await K.runWorld({ code, parts, ...more })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return trace.response
}

// Why: the second lock's lease, granted before the wait, ran out during it, so it held nothing
test('a lock taken after a wait holds a lease granted after the wait', async () => {
  const out = await answer(`from katta import coordination
def handle():
    c = coordination("locks")
    c.lock("x", ttl=5).acquire()
    second = c.lock("x", ttl=5)
    won = second.acquire(timeout=10)
    second.refresh()
    return [won, second.is_acquired()]
`, [K.coordinationPart('locks')])
  assert.deepStrictEqual(out, [true, true])
})

// Why: with parameters the statement is a format string, so a `%` in quoted text or as modulo broke it
test('Athena and Redshift take a literal % next to a parameter', async () => {
  const out = await answer(`from katta.aws import boto3
import time
def handle():
    sql = "SELECT 'a%' AS s, 7 % 4 AS r, {} AS p"
    a = boto3.client("athena")
    one = a.start_query_execution(QueryString=sql.format("?"), ExecutionParameters=["5"])["QueryExecutionId"]
    r = boto3.client("redshift-data")
    two = r.execute_statement(WorkgroupName="dwh", Database="dev", Sql=sql.format(":p"), Parameters=[{"name": "p", "value": "5"}])["Id"]
    time.sleep(1)
    rows = a.get_query_results(QueryExecutionId=one)["ResultSet"]["Rows"]
    got = r.get_statement_result(Id=two)["Records"]
    return [[d["VarCharValue"] for d in rows[1]["Data"]], [list(f.values())[0] for f in got[0]]]
`, [drawn(K.warehousePart('dwh', 'CREATE TABLE events (name text);'), 'aws.athena')])
  assert.deepStrictEqual(out, [['a%', '3', '5'], ['a%', 3, 5]])
})

// ---- the check before a run -----------------------------------------------------------------------------------------
// Why one builder: a server and the parts of a kind, with arrows only to those named
async function findings(code, parts, arrows = [], helpers = {}) {
  const built = await buildDesign({
    canvas: { parts: [{ id: 'api', kind: 'server' }, ...parts.map(([id, kind, component]) => ({ id, kind, component }))], arrows: arrows.map((to) => ({ from: 'api', to })) },
    files: { 'api.py': code, ...Object.fromEntries(parts.filter((p) => p[3] !== undefined).map((p) => [`${p[0]}.${p[1] === 'data-warehouse' ? 'sql' : 'yaml'}`, p[3]])), ...helpers },
    runtime,
    latency: K.loadLatencyTable(),
  })
  return [...built.errors, ...built.wiringFound].map((e) => e.message)
}
const APP = (imports, body) => `from katta.${imports}\n${body}\ndef handle(request):\n    run()\n    return {"statusCode": 200}\n`
const AWS_PARTS = [['mail', 'notification', 'aws.ses', ''], ['pool', 'identity', 'aws.cognito', ''],
  ['dwh', 'data-warehouse', 'aws.redshift', 'CREATE TABLE events (name text);'], ['other', 'data-warehouse', 'aws.redshift', 'CREATE TABLE more (name text);'],
  ['jobs', 'queue', 'aws.sqs', 'queues:\n  jobs: {}\n']]

// Why: `send_email`, `delete_user` and `execute_statement` are also everyday names of the reader's own code
test('a method name alone asks for no arrow: only a call on a client of that service does', async () => {
  const own = APP('aws import boto3', `class Repo:
    def delete_user(self, user_id):
        return user_id
def send_email(order):
    return order
def run():
    repo = Repo()
    repo.delete_user(1)
    send_email(2)
    boto3.client("dynamodb").execute_statement(Statement="SELECT 1")`)
  assert.deepStrictEqual(await findings(own, AWS_PARTS), [])
  for (const body of ['def run():\n    boto3.client("sqs").list_queues()', 'sqs = boto3.client("sqs")\ndef run():\n    sqs.list_queues()',
    'class Jobs:\n    def __init__(self):\n        self.sqs = boto3.client("sqs")\n    def all(self):\n        return self.sqs.list_queues()\ndef run():\n    Jobs().all()',
    'def client():\n    return boto3.client("sqs")\ndef run():\n    client().list_queues()']) {
    assert.match((await findings(APP('aws import boto3', body), AWS_PARTS)).join(), /list_queues\(\) in api needs an arrow/, body)
  }
  const helper = { 'clients.py': 'from katta.aws import boto3\nsqs = boto3.client("sqs")\n' }
  assert.match((await findings('from clients import sqs\ndef handle(request):\n    sqs.list_queues()\n', AWS_PARTS, [], helper)).join(), /needs an arrow from api to jobs/)
})

// Why: a call that names its workgroup reaches that one, not every warehouse on the canvas
test('a named workgroup needs its own arrow only', async () => {
  const code = APP('aws import boto3', 'def run():\n    boto3.client("redshift-data").execute_statement(WorkgroupName="dwh", Sql="SELECT 1")')
  assert.deepStrictEqual(await findings(code, AWS_PARTS, ['dwh']), [])
})

// Why: the same mistake on Azure: `repo.get_secret("x")` is the reader's own
test('an Azure method name asks for nothing on the reader\'s own object', async () => {
  const parts = [['vault', 'secrets', 'azure.key-vault', 'secrets:\n  a: sample\n']]
  const own = APP('azure import SecretClient', 'class Repo:\n    def get_secret(self, name):\n        return name\n    def list_properties_of_secrets(self):\n        return []\ndef run():\n    repo = Repo()\n    repo.get_secret("x")\n    repo.list_properties_of_secrets()')
  assert.deepStrictEqual(await findings(own, parts), [])
  const theirs = APP('azure import SecretClient', 'def run():\n    client = SecretClient("https://v.vault.azure.net", None)\n    client.get_secret("nope")')
  assert.match((await findings(theirs, parts)).join(), /there is no secret called 'nope'/)
})

// ---- the libraries at run time ----------------------------------------------------------------------------------------
const SECRETS = 'secrets:\n  app_key: sample-key\n'
const kms = () => drawn(K.secretsPart('vault', SECRETS), 'aws.kms')

// Why: each client counted from one, so two of them drew the same "random" bytes
test('two KMS clients draw different random bytes', async () => {
  const out = await answer('from katta.aws import boto3\ndef handle():\n    return [boto3.client("kms").generate_random(NumberOfBytes=16)["Plaintext"].hex() for _ in range(2)]\n', [kms()])
  assert.notStrictEqual(out[0], out[1])
})

// Why: a version named by a put's request token has dashes, and was refused as no version at all
test('KMS signs and verifies under any version the store knows', async () => {
  const out = await answer(`from katta.aws import boto3
def handle():
    boto3.client("secretsmanager").put_secret_value(SecretId="app_key", SecretString="two", ClientRequestToken="1b4e-28ba.2fa1-11d2-883f-0016d3cca427")
    k = boto3.client("kms")
    s = k.sign(KeyId="app_key", Message=b"m", SigningAlgorithm="HMAC")["Signature"]
    m = k.generate_mac(KeyId="app_key", Message=b"m", MacAlgorithm="HMAC_SHA_256")["Mac"]
    ok = [k.verify(KeyId="app_key", Message=b"m", SigningAlgorithm="HMAC", Signature=s)["SignatureValid"],
          k.verify_mac(KeyId="app_key", Message=b"m", MacAlgorithm="HMAC_SHA_256", Mac=m)["MacValid"]]
    try:
        k.verify(KeyId="app_key", Message=b"m", SigningAlgorithm="HMAC", Signature=b"junk")
    except k.exceptions.KMSInvalidSignatureException:
        ok.append("refused")
    return ok
`, [kms()])
  assert.deepStrictEqual(out, [true, true, 'refused'])
})

// Why: a whole-file upload or download left its handle open in the part for the rest of the run
test('Azure file upload and download leave no open handle', () => {
  const left = runtime.evalTrusted(`
import json
from katta.world import World
w = World(1, {"a.py": "from katta.azure import ShareClient"}, parts=json.loads(${JSON.stringify(JSON.stringify([drawn(K.filesPart('media'), 'azure.files')]))}),
          latency=json.loads(${JSON.stringify(JSON.stringify(K.loadLatencyTable()))}))
file = w.sandbox._facades["katta.azure"].ShareClient("https://a.file.core.windows.net", "media").get_file_client("a")
file.upload_file("hi")
file.download_file().readall()
len(w.part("media")._open_files)
`)
  assert.strictEqual(left, 0)
})

// Why: one lease id was checked against both files, so renaming over a leased file could never work
test('rename_file checks each file\'s lease against its own id', async () => {
  const out = await answer(`from katta.azure import ShareClient, HttpResponseError
def handle():
    s = ShareClient("https://a.file.core.windows.net", "media")
    a, b = s.get_file_client("a"), s.get_file_client("b")
    a.upload_file("one")
    b.upload_file("two")
    la, lb = a.acquire_lease(), b.acquire_lease()
    try:
        a.rename_file("b", overwrite=True, source_lease=la, destination_lease=la)
    except HttpResponseError:
        refused = True
    a.rename_file("b", overwrite=True, source_lease=la, destination_lease=lb)
    return [refused, s.get_file_client("b").download_file().readall().decode()]
`, [drawn(K.filesPart('media'), 'azure.files')])
  assert.deepStrictEqual(out, [true, 'one'])
})

// Why: the reply's tokens never matched the one sent, so the loop every guide shows did not end
test('the standard get_log_events loop ends and reads each event once', async () => {
  const out = await answer(`from katta.aws import boto3
def handle():
    logs = boto3.client("logs")
    logs.create_log_stream(logGroupName="obs", logStreamName="s")
    logs.put_log_events(logGroupName="obs", logStreamName="s", logEvents=[{"timestamp": i, "message": str(i)} for i in range(5)])
    seen, token, more = [], None, {}
    for _ in range(10):
        page = logs.get_log_events(logGroupName="obs", logStreamName="s", startFromHead=True, limit=2, **more)
        seen += [e["message"] for e in page["events"]]
        if page["nextForwardToken"] == token:
            back = logs.get_log_events(logGroupName="obs", logStreamName="s", nextToken="b/5", limit=2)
            return [seen, [e["message"] for e in back["events"]]]
        token = page["nextForwardToken"]
        more = {"nextToken": token}
`, [drawn(K.monitoringPart('obs'), 'aws.cloudwatch')])
  assert.deepStrictEqual(out, [['0', '1', '2', '3', '4'], ['3', '4']])
})

// Why: a row's own time was overwritten by the upload's, so a query by time answered wrong
test('a Log Analytics row keeps its own TimeGenerated', async () => {
  const out = await answer(`from katta.azure import LogsIngestionClient, LogsQueryClient
def handle():
    LogsIngestionClient("https://obs.ingest.monitor.azure.com", None).upload("r", "Custom-E_CL", [{"n": 1, "TimeGenerated": "2020-05-01T10:00:00Z"}, {"n": 2}])
    table = LogsQueryClient(None).query_workspace("obs", "E_CL", timespan=None).tables[0]
    when, n = table.columns.index("TimeGenerated"), table.columns.index("n")
    return sorted([r[n], r[when].year] for r in table.rows)
`, [drawn(K.monitoringPart('obs'), 'azure.monitor')])
  assert.deepStrictEqual(out, [[1, 2020], [2, 2026]])
})

// Why: a restarted first copy started a batch over the keys another copy still held, and both wrote them
test('a pipeline\'s pending bucket batch is finished by its holder, also after two restarts', async () => {
  const app = 'from katta import blob, redis\nfiles = blob("in-files")\ncache = redis("out")\ndef handle():\n    files.put_object(Bucket="in-files", Key="a", Body=b"3")\ndef read():\n    return cache.get("total")\n'
  const job = 'from katta import redis\ncache = redis("out")\nWINDOW_SECONDS = 5\ndef transform(record):\n    return int(record["Body"])\ndef write(window_start, rows):\n    cache.incrby("total", sum(rows))\n'
  const act = (action, args) => ({ actions: [{ part: 'job', action, args }] })
  const later = (ms) => ({ advance_ms: ms })
  const { traces, result } = await K.runWorld({
    code: app, extraFiles: { 'job.py': job },
    calls: [act('kill', { copy: 1 }), act('slow', { copy: 2, extra_ms: 60_000 }), { module: 'app', function: 'handle' }, later(10_000),
      act('restart', { copy: 1 }), later(120_000), act('kill', { copy: 1 }), later(120_000), { module: 'app', function: 'read' }],
    parts: [K.blobPart('store', 'buckets:\n  in-files: {}\n'), K.pipelinePart('job', 'store', { copies: 2 }), K.cachePart('out')],
  })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(traces.filter(Boolean).at(-1).response, '3')
})
