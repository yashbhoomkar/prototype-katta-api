// The LLD judge's per-service numbers (lld/services.yaml), built-in standbys and local token checks. Why: one number
// per kind failed correct designs on a cloud service and passed wrong ones.
'use strict'

const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const YAML = require('yaml')

const K = require('./judge2LldKit')
const { readServices, SERVICES, KINDS, UNLIMITED } = require('../judge2/lld/engine/services')
const { MODELS, modelFor } = require('../judge2/lld/engine/models')
const { engineDesign } = require('../judge2/lld/engine/design')
const { evaluate, busiestPool } = require('../judge2/lld/engine/steady')
const { scenario } = require('../judge2/lld/engine/state')
const { FAULTS } = require('../judge2/lld/faults')
const chaos = require('../judge2/lld/tests/kinds/chaos')
const { priceSql, sqlOperation } = require('../judge2/lld/meter/sqlPricing')

// Why one valid entry: each broken case below changes one thing of it
const PAGE = 'https://example.test/limits'
const NUMBER = { value: 5, unit: KINDS.queue.throughput.standard_messages_per_s.unit, source: PAGE, read: '2026-12-26', estimate: false }
const read = (id, entry) => readServices({ version: 1, services: { [id]: entry } }, KINDS, { 'aws.sqs': 'queue' })

test('the loader refuses an unknown id, a number the kind does not have, and a number with no source', () => {
  assert.strictEqual(read('aws.sqs', { numbers: { standard_messages_per_s: NUMBER } }).get('aws.sqs').numbers.standard_messages_per_s, 5)
  assert.throws(() => read('aws.sqz', { numbers: { standard_messages_per_s: NUMBER } }), /aws\.sqz: is not a component/)
  assert.throws(() => read('aws.sqs', { numbers: { point_read_per_s: NUMBER } }), /queue has no number point_read_per_s/)
  assert.throws(() => read('aws.sqs', { numbers: { standard_messages_per_s: { ...NUMBER, source: undefined } } }), /needs a https source/)
  assert.throws(() => read('aws.sqs', { numbers: { standard_messages_per_s: { ...NUMBER, unit: 'per minute' } } }), /measures it in/)
  assert.throws(() => read('aws.sqs', { built_in_standby: { failover_s: 1, spans_zones: true, estimate: false } }), /sources: needs url/)
})

test('a part with no component id, or a service with no row, keeps its kind\'s model', () => {
  assert.strictEqual(modelFor({ kind: 'queue' }), MODELS.queue)
  assert.strictEqual(modelFor({ kind: 'queue', component: 'aws.mq' }), MODELS.queue)
  // Why: a component id of another kind says nothing about this part
  assert.strictEqual(modelFor({ kind: 'queue', component: 'gcp.pubsub' }), MODELS.queue)
  assert.strictEqual(modelFor({ kind: 'queue', component: 'aws.sqs' }).rate.all, UNLIMITED)
})

// How each limit of the HLD judge's file is written in this table. Why a table: the two files name and count some
// limits differently, and a limit with no entry here has no number in the LLD table
const same = (key) => [key, (v) => v]
const SHARED = {
  'sql-database': { reads_per_second: same('point_read_per_s'), writes_per_second: same('point_write_per_s'), max_storage_tib: same('storage_max_tib'), max_connections: same('max_connections_managed_default') },
  'graph-database': { reads_per_second: same('reads_per_s'), writes_per_second: same('writes_per_s') },
  // Why times 4: the HLD judge counts a wide column read in units of 4 KB, this one in rows of 1 KB
  'wide-column-database': { reads_per_second: ['reads_per_s', (v) => v * 4], writes_per_second: same('writes_per_s'), max_row_kb: ['row_max_mb', (v) => v / 1024] },
  'file-storage': { reads_per_second: same('reads_per_s'), writes_per_second: same('writes_per_s') },
  'object-storage': { reads_per_second: same('reads_per_s'), writes_per_second: same('writes_per_s') },
  secrets: { reads_per_second: same('reads_per_s'), writes_per_second: same('writes_per_s') },
  queue: { messages_per_second: same('standard_messages_per_s'), max_message_kb: same('message_max_kib'), retention_default_days: ['retention_max_s', (v) => v * 86400] },
  pubsub: { publish_messages_per_second: same('standard_publishes_per_s_account'), max_message_kb: same('message_max_kib') },
  // Why: Kafka limits bytes, which the HLD judge counts and this one does not: taken at records of 1 KB
  'event-stream': { write_mb_per_second: ['write_records_s', (v) => v * 1000], read_mb_per_second: ['read_records_s', (v) => v * 1000], max_record_kb: ['record_max_mib', (v) => v / 1024] },
  'realtime-gateway': { outbound_messages_per_second: same('messages_per_s'), max_message_kb: same('message_max_kb') },
  'api-gateway': { max_payload_mb: same('payload_max_mb'), integration_timeout_s: same('integration_timeout_s') },
  function: { max_timeout_s: same('timeout_max_s'), max_sync_payload_mb: same('payload_sync_mb'), account_max_environments: same('account_concurrency_default') },
  identity: { sign_ups_per_second: same('sign_ups_per_s'), sign_ins_per_second: same('sign_ins_per_s'), user_reads_per_second: same('user_reads_per_s') },
  scheduler: { max_schedules: same('schedules_max'), invocations_per_second: same('fires_per_s') },
  dns: { queries_per_second: same('queries_per_s') },
  'data-warehouse': { loads_per_second: same('loads_per_s') },
  cache: { max_connections: same('maxclients_default') },
  cdn: { requests_per_second: same('requests_per_s') },
  workflow: { starts_per_second: same('starts_per_s') },
}
// Why left out: a record limit the HLD file lifts because bytes bound it; the bytes are what is compared above
const BYTE_BOUND = new Set(['write_records_per_second', 'read_records_per_second'])

const DEFAULT_NOT_MOST = new Set(['azure.queue-storage', 'azure.service-bus'])

test('both judges give a service the same figure', () => {
  const hld = YAML.parse(fs.readFileSync(path.join(__dirname, '../judge2/hld/services.yaml'), 'utf8')).services
  const blocks = Object.fromEntries(require('../../content/components.json').components.map((c) => [c.id, c.block]))
  const wrong = []
  let compared = 0
  for (const [id, entry] of Object.entries(hld)) {
    const kind = blocks[id]
    for (const limit of entry.limits || []) {
      const shared = SHARED[kind]?.[limit.name]
      if (!shared || BYTE_BOUND.has(limit.name)) continue
      // Why: for these two the HLD figure is how long a message is kept unless told otherwise; this table holds the longest
      if (limit.name === 'retention_default_days' && DEFAULT_NOT_MOST.has(id)) continue
      const [key, convert] = shared
      const group = ['throughput', 'latency', 'concurrency', 'limits', 'cost_model'].find((g) => KINDS[kind][g]?.[key])
      // Why skipped: the LLD table has no such number for this kind (a secrets write rate, say, it does have)
      if (!group) continue
      const mine = SERVICES.get(id)?.numbers[key] ?? KINDS[kind][group][key].value
      const theirs = limit.unlimited ? UNLIMITED : convert(limit.value)
      compared++
      if (mine !== theirs) wrong.push(`${id}.${key}: ${mine} here, ${theirs} in the HLD judge`)
    }
  }
  assert.deepStrictEqual(wrong, [])
  assert.ok(compared > 40, `${compared}`)
})

// Why one server in front of one part: the smallest design with that part on a request path
const spec = (name, kind, component, sizes = {}) => ({ name, kind, component, sizes, settings: {}, arrows: [] })
const design = (part) => engineDesign([{ ...spec('api', 'server', undefined, { copies: 20 }), arrows: [part.name] }, part])
const costs = (part, operation, count = 1) => ({
  endpoints: [{ endpoint: 'GET /x', share: 1, calls: [{ part: 'api', operation: 'GET', count: 1, bytes: 500 }, { part, operation, count, bytes: 500 }], after: [], cache: null }],
  background: [], caches: [], consumers: [], queries: [],
})
const goals = (peakRps) => ({ peakRps, records: 1000, skew: { top: 0.01, takes: 0.9 }, reads: new Set(['GET /x']), maxErrorRate: 0.01 })

test('a wrong design only a service number catches: 5,000 messages/s into one Storage queue', () => {
  const busy = (component) => busiestPool(evaluate(design(spec('q', 'queue', component)), costs('q', 'SendMessage'), goals(5000)).pools.filter((p) => p.part === 'q')).busy
  assert.ok(busy(undefined) < 1)
  assert.ok(busy('azure.queue-storage') > 1)
})

// The share of failed requests and the database's read capacity `t` seconds after a fault
function after(component, fault, params, t = 3600, sizes = {}) {
  const d = design(spec('db', 'sql-database', component, sizes))
  const engine = scenario(d)
  FAULTS[fault].applyToEngine(engine, params, 0)
  const result = evaluate(d, costs('db', 'SELECT'), goals(1000), { events: engine.events, t, replace: false })
  return { errors: result.errorRate, reads: result.pools.find((p) => p.part === 'db').capacity }
}
const kill = { part: 'db', units: 1 }

test('a built-in standby brings back a lost unit after its failover, with no extra capacity', () => {
  // Spanner: node rates of its own, back after 10 s, also after a lost zone
  assert.deepStrictEqual(after('gcp.spanner', 'kill', kill, 5), { errors: 1, reads: 0 })
  assert.deepStrictEqual(after('gcp.spanner', 'kill', kill), { errors: 0, reads: 22500 })
  assert.deepStrictEqual(after('gcp.spanner', 'zone_down', { zone: 'a' }), { errors: 0, reads: 22500 })
  // Azure SQL: a standby, but zone redundancy is a choice
  assert.deepStrictEqual(after('azure.sql-database', 'kill', kill), { errors: 0, reads: 8000 })
  assert.deepStrictEqual(after('azure.sql-database', 'zone_down', { zone: 'a' }), { errors: 1, reads: 0 })
})

test('with no built-in standby a part with no replica still dies for good', () => {
  for (const component of ['aws.rds', 'aws.aurora', 'gcp.cloud-sql', 'azure.database-postgresql', 'azure.database-mysql', undefined]) {
    assert.deepStrictEqual(after(component, 'kill', kill), { errors: 1, reads: 0 }, `${component}`)
  }
})

test('a drawn replica takes over as before, after the service\'s own failover time', () => {
  // Why 45 s: past the basic database's 30 s, short of RDS's 60 s
  const writes = (component) => {
    const d = design(spec('db', 'sql-database', component, { replicas: 1 }))
    const engine = scenario(d)
    FAULTS.kill.applyToEngine(engine, kill, 0)
    return evaluate(d, costs('db', 'INSERT'), goals(100), { events: engine.events, t: 45, replace: false }).errorRate
  }
  assert.strictEqual(writes(undefined), 0)
  assert.strictEqual(writes('aws.rds'), 1)
})

// One world with a queue drawn as `component`, sending one body of `kib` KiB
async function send(component, kib) {
  const part = { ...K.queuePart('jobs', ''), component }
  const out = await K.runWorld({ code: `from katta import queue\ndef handle():\n    queue("jobs").send_message(MessageBody="x" * ${kib * 1024})\n    return "sent"`, parts: [part] })
  return out.trace.response ?? out.trace.error.message
}

test('the Python world holds a service to its own message size', async () => {
  assert.strictEqual(await send(undefined, 100), 'sent')
  assert.notStrictEqual(await send('azure.queue-storage', 100), 'sent')
  assert.notStrictEqual(await send(undefined, 500), 'sent')
  assert.strictEqual(await send('aws.sqs', 500), 'sent')
})

// Signs a user in, then runs `body` with `t` the access token
const signedIn = (body) => ['from katta import identity', 'import time', 'def handle():', '    p = identity("people")', '    p.sign_up(Username="asha", Password="sample-password")',
  '    a = p.initiate_auth(AuthFlow="USER_PASSWORD_AUTH", AuthParameters={"USERNAME": "asha", "PASSWORD": "sample-password"})["AuthenticationResult"]', '    t = a["AccessToken"]', ...body.map((l) => `    ${l}`)].join('\n')
const people = (component) => ({ ...K.identityPart('people', 'access_token_seconds: 300\n'), ...(component ? { component } : {}) })
const calls = (out) => out.trace.hops.filter((h) => h.part === 'people').map((h) => h.operation)

test('checking a signed token is no request to the user pool; reading the user is', async () => {
  const out = await K.runWorld({ code: signedIn([
    'seen = [p.verify_token(AccessToken=t)["Username"]]',
    'p.revoke_token(Token=a["RefreshToken"])',
    // Why still good: a local check of a signed token does not see a revocation
    'seen.append(p.verify_token(AccessToken=t)["Username"])',
    'for _ in range(6):', '    time.sleep(60)',
    'for token in (t, "made-up"):', '    try:', '        p.verify_token(AccessToken=token)', '    except Exception:', '        seen.append("refused")',
    'return seen']), parts: [people()] })
  assert.deepStrictEqual(out.trace.response, ['asha', 'asha', 'refused', 'refused'], out.trace.error?.message)
  assert.deepStrictEqual(calls(out), ['sign_up', 'initiate_auth', 'revoke_token'])
})

test('verify_id_token makes no request; with check_revoked, and get_user, it asks the pool', async () => {
  const run = async (line) => calls(await K.runWorld({ code: `from katta.gcp.firebase_admin import auth\n${signedIn([line, 'return 1'])}`, // Why no file text: Google fixes the token life, so the 300 s of the pool above is refused for this service
    parts: [{ ...K.identityPart('people'), component: 'gcp.firebase-authentication' }] })).slice(2)
  assert.deepStrictEqual(await run('auth.verify_id_token(t)'), [])
  assert.deepStrictEqual(await run('auth.verify_id_token(t, check_revoked=True)'), ['get_user'])
  assert.deepStrictEqual(await run('auth.get_user("asha")'), ['admin_get_user'])
  assert.deepStrictEqual(await run('p.get_user(AccessToken=t)'), ['get_user'])
})

test('a drawn replica never makes a service with a standby slower to recover', () => {
  // Spanner: its own standby takes 10 s, the basic database's replica 30 s
  const d = design(spec('db', 'sql-database', 'gcp.spanner', { replicas: 1 }))
  const engine = scenario(d)
  FAULTS.kill.applyToEngine(engine, kill, 0)
  assert.strictEqual(evaluate(d, costs('db', 'INSERT'), goals(100), { events: engine.events, t: 15, replace: false }).errorRate, 0)
})

test('the advice names a replica of your own only when it is faster than the standby', () => {
  const why = (component) => chaos.FAULT_PLANS.kill.why({ design: design(spec('db', 'sql-database', component)), goals: goals(1) }, 'db')
  assert.match(why('azure.sql-database'), /standby takes 60 s to take over\. A replica of your own takes over in 30 s\./)
  assert.match(why('gcp.spanner'), /standby takes 10 s to take over\.$/)
})

test('a saved secrets file with a higher limit than the service\'s still loads', async () => {
  const part = { ...K.secretsPart('vault', 'secrets:\n  k: v\nrate_limit_per_s: 10000\n'), component: 'azure.key-vault' }
  const out = await K.runWorld({ code: 'from katta import secrets_manager\ndef handle():\n    return secrets_manager("vault").get_secret_value(SecretId="k")["SecretString"]', parts: [part] })
  assert.strictEqual(out.trace?.response, 'v', JSON.stringify(out.result.violations))
})

test('a queue counts sends, receives and deletes each against the message rate', () => {
  const d = design(spec('q', 'queue', 'azure.queue-storage'))
  const three = costs('q', 'SendMessage')
  three.endpoints[0].calls.push({ part: 'q', operation: 'ReceiveMessage', count: 1, bytes: 500 }, { part: 'q', operation: 'DeleteMessage', count: 1, bytes: 500 })
  // Why 1,500: under 2,000 each, over it if the three were added up
  const pools = evaluate(d, three, goals(1500)).pools.filter((p) => p.part === 'q')
  assert.deepStrictEqual(pools.map((p) => [p.pool, p.busy]), [['delete', 0.75], ['receive', 0.75], ['send', 0.75]])
})

test('a batch weighs its messages on the queue, not one call', async () => {
  const runtime = await K.getPythonRuntime()
  // Why through main.py with `meter`: only a metered run writes what a call weighs
  const app = ['from katta import APIRouter', 'from katta.aws import boto3', 'router = APIRouter()', '', '@router.get("/x")', 'def x():', '    s = boto3.client("sqs")', '    url = s.get_queue_url(QueueName="jobs")["QueueUrl"]',
    '    s.send_message_batch(QueueUrl=url, Entries=[{"Id": str(i), "MessageBody": "a"} for i in range(5)])', '    got = s.receive_message(QueueUrl=url, MaxNumberOfMessages=5)["Messages"]',
    '    s.delete_message_batch(QueueUrl=url, Entries=[{"Id": str(i), "ReceiptHandle": m["ReceiptHandle"]} for i, m in enumerate(got)])', '    return {}'].join('\n')
  const out = runtime.runTest({
    seed: 1, latency: K.loadLatencyTable(), meter: true, files: { 'app.py': app },
    parts: [{ name: 'app', kind: 'server', file: 'app.py', copies: 1, arrows: ['jobs'] }, K.queuePart('jobs', '')],
    frontdoor: { endpoints: [{ title: 'X', method: 'GET', path: '/x', called_by: ['c'], response: { status: 200 } }], callers: { c: { enter: 'app' } }, caller_names: {} },
    steps: [{ send: { method: 'GET', path: '/x' } }],
  })
  const units = out.steps[0].trace.hops.filter((h) => h.part === 'jobs' && h.operation !== 'GetQueueUrl').map((h) => [h.operation, h.detail.meter.units])
  assert.deepStrictEqual(units, [['SendMessage', 5], ['ReceiveMessage', 5], ['DeleteMessage', 5]])
})

test('a changed row and a read on the primary are priced by the service\'s own rates', () => {
  const prices = (component) => ({ db: modelFor({ kind: 'sql-database', component }) })
  const priced = (component) => {
    const hop = { part: 'db', operation: 'SELECT', start_ms: 0, end_ms: 1, detail: { kind: 'select', sql: 'SELECT 1 FOR UPDATE', rows: 1, meter: {} } }
    priceSql([{ hops: [hop] }], { db: 'sql-database' }, prices(component))
    return [hop.detail.meter.units, sqlOperation(hop)]
  }
  assert.deepStrictEqual(priced(undefined), [0.25, 'SELECT FOR UPDATE'])
  assert.deepStrictEqual(priced('gcp.spanner'), [3500 / 22500, 'SELECT FOR UPDATE'])
  // Why: writes have no limit there, so the read counts against reads
  assert.deepStrictEqual(priced('aws.aurora-dsql'), [undefined, null])
})
