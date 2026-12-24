// tests: the faults of the second review of the Google libraries (and the read check they share with the warehouse).
// One test each, so that a fault that comes back is named. No cloud is called.
const { test, before } = require('node:test')
const assert = require('node:assert')
const K = require('./judge2LldKit')
const { buildDesign } = require('../judge2/lld/build/build')

let runtime
before(async () => { runtime = await K.getPythonRuntime() })

const drawn = (part, component) => ({ ...part, component })

// Why one helper: every run test wants the handler's answer and no error on the way
async function answer(code, parts) {
  const { trace, result } = await K.runWorld({ code, parts })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return trace.response
}

const lake = () => drawn(K.warehousePart('sales', 'CREATE TABLE events (name text, n int);'), 'gcp.bigquery')

// Why: a `(` in a comment and `1SET` each hid a write from a second reading of the text
test('a GQL query cannot write, however the write is spelled', async () => {
  const out = await answer(`from katta import graph
from katta.gcp import spanner, exceptions
def handle():
    graph("social").session().run("CREATE (:Person {id: 'a', age: 1})")
    db = spanner.Client().instance("i").database("social")
    refused = []
    for gql in ("GRAPH g MATCH (p:Person) // (\\nSET p.age = 2 RETURN p.id", "GRAPH g MATCH (p:Person) WHERE p.age = 1SET p.age = 2 RETURN p.id"):
        try:
            with db.snapshot() as s:
                list(s.execute_sql(gql))
        except exceptions.InvalidArgument:
            refused.append(True)
    with db.snapshot() as s:
        ages = [r[0] for r in s.execute_sql("GRAPH g MATCH (p:Person) /* ( */ RETURN p.age")]
    return [refused, ages]
`, [drawn(K.graphPart('social'), 'gcp.spanner-graph')])
  assert.deepStrictEqual(out, [[true, true], [1]])
})

// Why: SQLite runs REPLACE INTO after WITH, so it passed as a SELECT and wrote to the warehouse
test('a warehouse query cannot write with WITH ... REPLACE INTO', async () => {
  const out = await answer(`from katta.gcp import bigquery, exceptions
def handle():
    c = bigquery.Client()
    try:
        c.query("WITH a AS (SELECT 'x' AS name, 1 AS n) REPLACE INTO events SELECT name, n FROM a").result()
    except exceptions.BadRequest:
        refused = True
    return [refused, len(list(c.list_rows("p.sales.events")))]
`, [lake()])
  assert.deepStrictEqual(out, [true, 0])
})

// Why: settings written as attributes after the constructor were silently ignored
test('BigQuery job settings set after the constructor are refused too', async () => {
  const out = await answer(`from katta.gcp import bigquery, exceptions
def handle():
    c = bigquery.Client()
    out = []
    for name, value in (("dry_run", True), ("destination", "p.sales.other"), ("write_disposition", "WRITE_TRUNCATE")):
        config = bigquery.QueryJobConfig()
        setattr(config, name, value)
        try:
            c.query("SELECT 1 AS n", job_config=config).result()
        except exceptions.BadRequest:
            out.append(name)
    config = bigquery.LoadJobConfig()
    config.write_disposition = "WRITE_TRUNCATE"
    try:
        c.load_table_from_json([{"name": "a", "n": 1}], "p.sales.events", job_config=config).result()
    except exceptions.BadRequest:
        out.append("load")
    return out
`, [lake()])
  assert.deepStrictEqual(out, ['dry_run', 'destination', 'write_disposition', 'load'])
})

// Why: a call that names no part demanded an arrow to whichever part of the kind came first
test('a nameless call asks for the part its text names, and for none when several could be meant', async () => {
  const parts = [['analytics', 'data-warehouse'], ['logs', 'data-warehouse']]
  const check = async (body, arrows) => {
    const built = await buildDesign({
      canvas: { parts: [{ id: 'api', kind: 'server' }, ...parts.map(([id, kind]) => ({ id, kind, component: 'gcp.bigquery' }))], arrows: arrows.map((to) => ({ from: 'api', to })) },
      files: { 'api.py': `from katta.gcp import bigquery\ndef handle(request):\n    ${body}\n    return {"statusCode": 200}\n`, 'analytics.sql': 'CREATE TABLE a (n int);', 'logs.sql': 'CREATE TABLE events (n int);' },
      runtime,
      latency: K.loadLatencyTable(),
    })
    return [...built.errors, ...built.wiringFound].map((e) => e.message).join()
  }
  assert.strictEqual(await check('bigquery.Client().query("SELECT 1")', ['logs']), '')
  assert.strictEqual(await check('bigquery.Client().query("SELECT n FROM `p.logs.events`")', ['logs']), '')
  assert.match(await check('bigquery.Client().insert_rows_json("p.analytics.a", [])', ['logs']), /needs an arrow from api to analytics/)
})

// Why: a failed chunk raised, and the messages already sent were reported nowhere
test('send_each puts a chunk that fails into its responses and does not raise', async () => {
  const code = `from katta.gcp import messaging
def handle():
    r = messaging.send_each([messaging.Message(token="t%d" % i) for i in range(60)])
    return [r.success_count, r.failure_count, len(r.responses), r.responses[0].exception is not None]
`
  const push = drawn(K.notificationPart('push'), 'gcp.firebase-cloud-messaging')
  const { trace, result } = await K.runWorld({ code, parts: [push], calls: [{ actions: [{ part: 'push', action: 'kill' }] }, { module: 'app', function: 'handle' }] })
  assert.ok(result.ok, JSON.stringify(result.violations))
  const ran = result.traces.filter(Boolean).at(-1)
  assert.deepStrictEqual([ran.error, ran.response], [null, [0, 60, 60, true]])
})

// Why: every job with its rows was kept for the whole run
test('only the most recent BigQuery jobs are kept, with ids that do not repeat', async () => {
  const out = await answer(`from katta.gcp import bigquery, exceptions
def handle():
    c = bigquery.Client()
    ids = [c.query("SELECT 1 AS n").job_id for _ in range(105)]
    try:
        c.get_job(ids[0])
    except exceptions.NotFound:
        gone = True
    return [len(set(ids)), len(c.list_jobs()), gone, c.get_job(ids[-1]).job_id == ids[-1]]
`, [lake()])
  assert.deepStrictEqual(out, [105, 100, true, true])
})

// Why: one value the engine refused raised for the whole insert
test('insert_rows_json reports a row the engine refuses by its index', async () => {
  const out = await answer(`from katta.gcp import bigquery
def handle():
    c = bigquery.Client()
    rows = [{"name": "a", "n": 1}, {"name": "b", "n": "many"}, {"name": "c", "n": 3}]
    all_or_none = c.insert_rows_json("p.sales.events", rows)
    before = len(list(c.list_rows("p.sales.events")))
    skipped = c.insert_rows_json("p.sales.events", rows, skip_invalid_rows=True)
    return [[(e["index"], e["errors"][0]["reason"]) for e in all_or_none], before,
            [e["index"] for e in skipped], len(list(c.list_rows("p.sales.events")))]
`, [lake()])
  assert.deepStrictEqual(out, [[[0, 'stopped'], [1, 'invalid'], [2, 'stopped']], 0, [1], 2])
})

// Why: an empty list became `IN (NULL)`, which drops every row under NOT
test('NOT IN UNNEST of an empty array returns every row', async () => {
  const out = await answer(`from katta.gcp import bigquery
def handle():
    c = bigquery.Client()
    c.insert_rows_json("p.sales.events", [{"name": "a", "n": 1}])
    config = bigquery.QueryJobConfig(query_parameters=[bigquery.ArrayQueryParameter("skip", "STRING", [])])
    count = lambda word: len(list(c.query("SELECT name FROM sales.events WHERE name " + word + " UNNEST(@skip)", job_config=config).result()))
    return [count("NOT IN"), count("IN")]
`, [lake()])
  assert.deepStrictEqual(out, [1, 0])
})

// Why: the pool's longer minimum refused passwords Firebase takes; a disabled user kept getting tokens
test('Firebase takes a 6 character password, and a disabled user\'s refresh token is refused', async () => {
  const out = await answer(`from katta import identity
from katta.gcp.firebase_admin import auth
def handle():
    auth.create_user(uid="asha", password="abc123")
    auth.update_user("asha", password="xyz789")
    pool = identity("users")
    got = pool.initiate_auth(AuthFlow="USER_PASSWORD_AUTH", AuthParameters={"USERNAME": "asha", "PASSWORD": "xyz789"})
    token = got["AuthenticationResult"]["RefreshToken"]
    auth.update_user("asha", disabled=True)
    try:
        pool.initiate_auth(AuthFlow="REFRESH_TOKEN_AUTH", AuthParameters={"REFRESH_TOKEN": token})
    except Exception as e:
        return "disabled" in str(e)
    return False
`, [drawn(K.identityPart('users'), 'gcp.identity-platform')])
  assert.strictEqual(out, true)
})

// Why: the vector the caller gave was replaced by one made here
test('raw_encrypt uses the initialization vector it is given', async () => {
  const out = await answer(`from katta.gcp import kms
def handle():
    c = kms.KeyManagementServiceClient()
    name = c.crypto_key_version_path("p", "l", "r", "app_key", 1)
    box = c.raw_encrypt(request={"name": name, "plaintext": b"card", "initialization_vector": b"123456789012"})
    opened = c.raw_decrypt(request={"name": name, "ciphertext": box.ciphertext, "initialization_vector": b"123456789012"})
    return [box.initialization_vector.decode(), opened.plaintext.decode()]
`, [drawn(K.secretsPart('keys', 'secrets:\n  app_key: sample-key\n'), 'gcp.cloud-kms')])
  assert.deepStrictEqual(out, ['123456789012', 'card'])
})
