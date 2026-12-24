// The comments at the top of every code file (judge2/lld/notes.js): every call, setting, error and event they name is run against the real simulators,
// so a change of the runtime that makes a note wrong fails here.
const test = require('node:test')
const assert = require('node:assert/strict')
const K = require('./judge2LldKit')
const { buildDesign } = require('../judge2/lld/build/build')
const { drawingNotes, CLIENTS, SQL_TYPES, CQL_TYPES, POLICIES } = require('../judge2/lld/notes')

const indent = (lines, by = '    ') => lines.map((l) => by + l).join('\n')

// Why one fixture per kind: the example calls name a table `items` and columns `id`, `name`; a name the file of a part gives (table, bucket) is the part's
const FIXTURES = {
  'sql-database': (n) => K.sqlPart(n, 'CREATE TABLE items (id TEXT PRIMARY KEY, name TEXT);'),
  'wide-column-database': (n) => K.cqlPart(n, 'CREATE TABLE items (id text PRIMARY KEY, name text);'),
  cache: (n) => K.cachePart(n),
  'key-value-store': (n) => K.kvPart(n, `tables:\n  ${n}:\n    partition_key: {name: id, type: S}\n`),
  'document-database': (n) => K.docsPart(n, `collections:\n  ${n}: {}\n`),
  'object-storage': (n) => K.blobPart(n, `buckets:\n  ${n}:\n    versioning: false\n`),
  'search-engine': (n) => K.searchPart(n, `indexes:\n  ${n}:\n    fields:\n      name: {type: text}\n`),
  'realtime-gateway': (n) => K.realtimePart(n),
  notification: (n) => K.notificationPart(n),
  'file-storage': (n) => K.filesPart(n),
  'graph-database': (n) => K.graphPart(n),
  'time-series-database': (n) => K.timeseriesPart(n, 'buckets:\n  metrics: {}\n'),
  'vector-database': (n) => K.vectorPart(n, 'collections:\n  articles: {dimension: 3}\n'),
  'coordination-service': (n) => K.coordinationPart(n),
  workflow: (n) => K.workflowPart(n, 'StartAt: Done\nStates:\n  Done: {Type: Succeed}\n'),
  queue: (n) => K.queuePart(n, `queues:\n  ${n}: {}\n`),
  pubsub: (n) => K.topicPart(n, `topics:\n  ${n}:\n    subscriptions: []\n`),
  'event-stream': (n) => K.streamPart(n, `topics:\n  ${n}:\n    retention_hours: 24\n`, 3),
  'identity': (n) => K.identityPart(n),
  'secrets': (n) => K.secretsPart(n, 'secrets:\n  db_password: sample-password\n'),
  'ml-model': (n) => K.mlPart(n),
  'monitoring': (n) => K.monitoringPart(n),
  'data-warehouse': (n) => K.warehousePart(n, 'CREATE TABLE events (name text, user_id text);'),
}
const NAME = 'store_one'
// what a call names inside the part: a bucket cannot hold `_` (templates.js innerName)
const inner = (kind) => (kind === 'object-storage' ? 'store-one' : NAME)
// The note a server gets about one part of this kind
const noteOf = (kind) => drawingNotes({
  parts: [{ stem: 'app', block: 'server', name: 'app', serves: [] }, { stem: NAME, block: kind, name: inner(kind) }],
  arrows: [{ from: 'app', to: NAME }],
  endpoints: [],
}).of('app').parts[NAME]

// Runs the note's own import and open lines, then `body` in a fresh world with the part, after `actions` on it
async function inWorld(kind, body, actions = []) {
  const [, imports, open] = noteOf(kind)
  const code = `${imports.trim()}\n${open.trim()}\n\ndef handle():\n${indent(body)}\n`
  const { result, traces } = await K.runWorld({ code, parts: [kind === 'object-storage' ? K.blobPart(NAME, `buckets:\n  ${inner(kind)}:\n    versioning: false\n`) : FIXTURES[kind](NAME)], calls: [{ module: 'app', function: 'handle', actions }] })
  assert.equal(result.ok, true, JSON.stringify(result.violations))
  return traces[0]
}

test('every kind code can open has a fixture here, so none goes unchecked', () => {
  assert.deepEqual(Object.keys(FIXTURES).sort(), Object.keys(CLIENTS).sort())
})

for (const [kind, client] of Object.entries(CLIENTS)) {
  const rows = client.rows(NAME, inner(kind)).map(([line]) => line)

  test(`${kind}: the note's example runs as written`, async () => {
    const note = noteOf(kind).join('\n')
    for (const line of rows) assert.ok(note.includes(line), line)
    const trace = await inWorld(kind, rows)
    assert.equal(trace.error, null, trace.error?.message)
  })

  for (const [word, action, names] of [['down', { part: NAME, action: 'kill' }, client.down], ['too slow', { part: NAME, action: 'slow', args: { extra_ms: 200000 } }, client.slow]]) {
    test(`${kind}: when it is ${word}, each call raises an error the note names`, async () => {
      // Why each row alone: the note says it of every call, and the first failure would hide the rest
      const body = rows.flatMap((line, i) => ['try:', `    ${line}`, `    r${i} = "no error"`, `except (${names.join(', ')}) as e:`, `    r${i} = type(e).__name__`])
      // a row that only reads what another row assigned cannot run alone; every row here is a call of its own
      const trace = await inWorld(kind, [...body, `return [${rows.map((_, i) => `r${i}`).join(', ')}]`], [action])
      assert.equal(trace.error, null, trace.error?.message)
      const raised = trace.response
      // Why at least one and no other error: a call that stays on the caller's side (building a request) cannot fail
      assert.ok(raised.some((r) => r !== 'no error'), JSON.stringify(raised))
      assert.equal(raised.filter((r) => r === 'no error').length, 0, JSON.stringify(raised))
    })
  }
}

// Why: the block is the only multi-line example, so it runs as written here, and what its comments promise holds
test('sql-database: the note\'s transaction block runs as written and commits', async () => {
  const note = noteOf('sql-database')
  const block = CLIENTS['sql-database'].block(NAME)
  for (const line of block) assert.ok(note.join('\n').includes(line), line)
  const trace = await inWorld('sql-database', [`${NAME}.execute("INSERT INTO items (id, name) VALUES ('a1', 'A')")`, ...block,
    `return ${NAME}.execute("SELECT name FROM items").fetchone()[0]`])
  assert.equal(trace.error, null, trace.error?.message)
  assert.equal(trace.response, 'B')
  assert.deepEqual(trace.hops.map((h) => h.operation).filter((o) => ['BEGIN', 'COMMIT'].includes(o)), ['BEGIN', 'COMMIT'])
})

test('what the notes say comes back does come back', async () => {
  const expect = async (kind, body, value) => {
    const trace = await inWorld(kind, body)
    assert.equal(trace.error, null, trace.error?.message)
    assert.deepEqual(trace.response, value, kind)
  }
  const rows = (kind) => CLIENTS[kind].rows(NAME, inner(kind)).map(([line]) => line)
  await expect('sql-database', [...rows('sql-database'), 'return [row[0], row[1], rows[0][0], type(row).__name__]'], ['a1', 'Asha', 'a1', 'tuple'])
  await expect('sql-database', [rows('sql-database')[0], `d = sql("${NAME}", row_factory="dict")`, 'return d.execute("SELECT name FROM items WHERE id = %s", ("a1",)).fetchone()["name"]'], 'Asha')
  await expect('wide-column-database', [...rows('wide-column-database').slice(0, 2), 'a = [row.name, row[1]]', `return a + [${rows('wide-column-database')[2]}]`], ['Asha', 'Asha', false])
  const r = rows('cache')
  await expect('cache', [`a = ${r[0]}`, `b = ${r[1]}`, `c = ${r[2]}`, `d = ${r[3]}`, `return [a, b, c, d, ${r[4]}]`], [true, null, 'value', 1, 1])
  await expect('key-value-store', [rows('key-value-store')[0], 'try:', `    ${rows('key-value-store')[0]}`, 'except ClientError as e:', '    code = e.response["Error"]["Code"]', rows('key-value-store')[1], 'return [code, type(item["n"]).__name__]'], ['ConditionalCheckFailedException', 'Decimal'])
  const dup = await inWorld('document-database', [rows('document-database')[0], rows('document-database')[0]])
  assert.equal(dup.error.kind, 'DuplicateKeyError')
  const gone = await inWorld('object-storage', [`${NAME}.get_object(Key="none")`])
  assert.equal(gone.error.kind, 'NoSuchKey')
  await expect('search-engine', [...rows('search-engine'), 'return found["hits"]["hits"][0]["_source"]'], { name: 'Asha' })
})

// ---- the parts called over HTTP, and what calls a function or a worker: whole designs through the real build ------------------------------------------------

const PROBLEM = { endpoints: [{ method: 'GET', path: '/x/{id}', called_by: ['c'], response: { status: 200, body: { type: 'object', fields: {} } } }], callers: [{ id: 'c', name: 'C' }] }
const SERVER_B = 'from katta import APIRouter\nrouter = APIRouter()\n\n@router.get("/x/{id}")\ndef x(id: str):\n    return {"ok": True}\n'

// Sends GET /x/1 to the front of a built design and returns the trace, then what the worker or function printed
async function design({ parts, arrows, files }, { actions = [], advance = 0, wait = 0 } = {}) {
  const runtime = await K.getPythonRuntime()
  const latency = K.loadLatencyTable()
  const canvas = { parts: [{ id: 'client_1', kind: 'client', caller: 'c' }, ...parts], arrows: [{ from: 'client_1', to: 'a' }, ...arrows] }
  const built = await buildDesign({ canvas, files, problem: PROBLEM, runtime, latency, seed: 1 })
  assert.equal(built.ok, true, JSON.stringify(built.errors))
  const python = Object.fromEntries(Object.entries(built.workspace.python).map(([p, m]) => [p, m.source]))
  // `wait`: simulated time between the actions and the request
  const steps = [{ actions }, ...(wait ? [{ advance_ms: wait }] : []), { send: { method: 'GET', path: '/x/1', caller: 'c' } }, ...(advance ? [{ advance_ms: advance }] : [])]
  const out = runtime.runTest({ seed: 1, files: python, parts: built.parts, latency, frontdoor: built.frontdoor, meter: true, steps })
  const at = wait ? 2 : 1
  return { trace: out.steps[at].trace, deliveries: advance ? out.steps[at + 1].deliveries : [] }
}
const A = { id: 'a', kind: 'server', file: 'a.py' }
const router = (head, body) => `from katta import APIRouter\n${head}\nrouter = APIRouter()\n\n@router.get("/x/{id}")\ndef x(id: str):\n${indent(body)}\n`

const HTTP_TARGETS = {
  server: { extra: [{ id: 'b', kind: 'server', file: 'b.py' }], arrows: [], files: { 'b.py': SERVER_B }, target: 'b' },
  'load-balancer': {
    extra: [{ id: 't', kind: 'load-balancer', file: 't.yaml' }, { id: 'b', kind: 'server', file: 'b.py' }], arrows: [{ from: 't', to: 'b' }],
    files: { 't.yaml': 'load_balancer:\n  rules:\n    - forward_to: b\n  target_groups:\n    b: {}\n', 'b.py': SERVER_B }, target: 't',
  },
  'api-gateway': {
    extra: [{ id: 't', kind: 'api-gateway', file: 't.yaml' }, { id: 'b', kind: 'server', file: 'b.py' }], arrows: [{ from: 't', to: 'b' }],
    files: { 't.yaml': 'api_gateway:\n  routes:\n    - route: "GET /x/{id}"\n      target: b\n', 'b.py': SERVER_B }, target: 't',
  },
  cdn: {
    extra: [{ id: 't', kind: 'cdn', file: 't.yaml' }, { id: 'b', kind: 'server', file: 'b.py' }], arrows: [{ from: 't', to: 'b' }],
    files: { 't.yaml': 'cdn:\n  origin: b\n  behaviors:\n    - path: "*"\n      cache: false\n', 'b.py': SERVER_B }, target: 't',
  },
  waf: {
    extra: [{ id: 't', kind: 'waf', file: 't.yaml' }, { id: 'b', kind: 'server', file: 'b.py' }], arrows: [{ from: 't', to: 'b' }],
    files: { 't.yaml': 'waf:\n  mode: prevention\n  default_action: allow\n  rules: []\n', 'b.py': SERVER_B }, target: 't',
  },
  'external-service': {
    extra: [{ id: 't', kind: 'external-service', file: 't.yaml' }], arrows: [],
    files: { 't.yaml': 'outside_service:\n  name: t\n  endpoints:\n    - route: "GET /status"\n      success: { status: 200, body: { status: string } }\n' }, target: 't',
  },
}

for (const [kind, d] of Object.entries(HTTP_TARGETS)) {
  test(`${kind} called over HTTP: the note's call, its errors and what it answers when all behind it is down`, async () => {
    const stem = d.target
    const serverParts = [{ stem: 'a', block: 'server', name: 'a', serves: [] }, ...d.extra.map((p) => ({ stem: p.id, block: p.kind, name: p.id, serves: p.kind === 'server' ? ['GET /x/{id}'] : [] }))]
    const note = drawingNotes({ parts: serverParts, arrows: [{ from: 'a', to: stem }, ...d.arrows], endpoints: PROBLEM.endpoints }).of('a').parts[stem]
    const call = note.find((l) => l.trim().startsWith('r = ')).trim().split('   #')[0]
    if (kind !== 'external-service') assert.match(note[0], /It answers GET \/x\/\{id\}/)
    const run = (actions) => design({
      parts: [A, ...d.extra], arrows: [{ from: 'a', to: stem }, ...d.arrows],
      files: { ...d.files, 'a.py': router(`${note[1].trim()}\n${note[2].trim()}`, ['try:', `    ${call}`, 'except httpx.ConnectError:', '    return {"raised": "ConnectError"}', 'except httpx.ReadTimeout:', '    return {"raised": "ReadTimeout"}', 'return {"status": r.status_code}']) },
    }, { actions })
    const body = async (actions) => (await run(actions)).trace.response.body
    assert.deepEqual(await body([]), { status: 200 })
    assert.deepEqual(await body([{ part: stem, action: 'kill' }]), { raised: 'ConnectError' })
    // Why the part behind a front: a front part only passes on, so "slow" is the slowness of what answers
    assert.deepEqual(await body([{ part: d.arrows.length ? 'b' : stem, action: 'slow', args: { extra_ms: 200000 } }]), { raised: 'ReadTimeout' })
    if (!d.arrows.length) return
    const behindDown = await body([{ part: 'b', action: 'kill' }])
    assert.deepEqual(behindDown, note.some((l) => l.includes('502')) ? { status: 502 } : { raised: 'ConnectError' })
    assert.equal(note.some((l) => l.includes('502')), kind !== 'waf')
  })
}

// Why after a minute too: the first answer is not the lasting one, and the front parts pass a balancer's answer through (seen in review: the note said
// only 502). Each front alone and in front of a balancer
const LB_FILE = (to) => `load_balancer:\n  rules:\n    - forward_to: ${to}\n  target_groups:\n    ${to}: {}\n`
const CHAINS = {
  'load-balancer': ['load-balancer', 'server'],
  'api-gateway': ['api-gateway', 'server'],
  cdn: ['cdn', 'server'],
  'api-gateway before a balancer': ['api-gateway', 'load-balancer', 'server'],
  'cdn before a balancer': ['cdn', 'load-balancer', 'server'],
  'waf before a balancer': ['waf', 'load-balancer', 'server'],
}
for (const [name, kinds] of Object.entries(CHAINS)) {
  test(`${name}, all behind it down: the note says the first answer and the lasting one`, async () => {
    const front = HTTP_TARGETS[kinds[0]]
    const balanced = kinds.length === 3
    const extra = [front.extra[0], ...(balanced ? [{ id: 'l', kind: 'load-balancer', file: 'l.yaml' }] : []), { id: 'b', kind: 'server', file: 'b.py' }]
    // the front's own file, sent on to the balancer when there is one
    const first = balanced ? front.files['t.yaml'].replace(/\bb\b(?=\n|: \{\})/g, 'l') : front.files['t.yaml']
    const files = { ...front.files, 't.yaml': first, ...(balanced ? { 'l.yaml': LB_FILE('b') } : {}), 'a.py': router('from katta import http\nt = http("t")', ['return {"status": t.get("/x/1").status_code}']) }
    const arrows = balanced ? [{ from: 't', to: 'l' }, { from: 'l', to: 'b' }] : [{ from: 't', to: 'b' }]
    const parts = [{ stem: 'a', block: 'server', name: 'a', serves: [] }, ...extra.map((p) => ({ stem: p.id, block: p.kind, name: p.id, serves: [] }))]
    const note = drawingNotes({ parts, arrows: [{ from: 'a', to: 't' }, ...arrows], endpoints: PROBLEM.endpoints }).of('a').parts.t.join('\n')
    const run = (advance) => design({ parts: [A, ...extra], arrows: [{ from: 'a', to: 't' }, ...arrows], files }, { actions: [{ part: 'b', action: 'kill' }], wait: advance })
    const lasting = balanced || kinds[0] === 'load-balancer' ? 503 : 502
    assert.deepEqual((await run(0)).trace.response.body, { status: 502 })
    assert.deepEqual((await run(60000)).trace.response.body, { status: lasting })
    assert.match(note, /status_code is 502/)
    assert.equal(/then 503/.test(note), lasting === 503)
  })
}

// Why against the judge's own canvas: the note must name the feed the judge connects, whatever the parts are called (seen in review: always the queue)
test('a part with two feeds is told about the one the judge reads', () => {
  const { canvasFromDrawing } = require('../judge2/lld/submit/drawing')
  const told = (kind, feeds) => {
    const drawing = {
      parts: [{ id: 'n1', kind }, ...feeds.map(([id, k]) => ({ id, kind: k }))],
      arrows: feeds.map(([id]) => ({ from: id, to: 'n1' })),
    }
    // the names are in the other order than the ids, so an order by name would show
    const names = Object.fromEntries([['n1', 'w'], ...feeds.map(([id], i) => [id, `feed_${'ba'[i]}`])])
    const settings = canvasFromDrawing({ drawing, names, blockOf: (c) => c }).canvas.parts.find((p) => p.id === 'w').settings
    const parts = drawing.parts.map((p) => ({ id: p.id, stem: names[p.id], block: p.kind, name: names[p.id] }))
    const note = drawingNotes({ parts, arrows: drawing.arrows.map((a) => ({ from: names[a.from], to: names[a.to] })), endpoints: [] }).of('w').lines[0]
    return { read: settings.source ?? names[feeds.find(([, k]) => k === settings.trigger)?.[0]], note }
  }
  for (const [kind, feeds] of [
    ['worker', [['n2', 'event-stream'], ['n3', 'queue']]],
    ['worker', [['n2', 'queue'], ['n3', 'event-stream']]],
    ['worker', [['n2', 'queue'], ['n3', 'queue']]],
    ['function', [['n2', 'pubsub'], ['n3', 'queue']]],
  ]) {
    const { read, note } = told(kind, feeds)
    assert.ok(note.includes(read), `${kind} ${JSON.stringify(feeds)}: the judge reads ${read}; the note says: ${note}`)
  }
})

// Why the expressions of the note itself: each is printed by the handler the judge calls, so a changed event shape fails here
const expressions = (lines) => lines.filter((l) => /^ {2}(msg|event)/.test(l)).flatMap((l) => l.trim().split('   #')[0].split(', ').map((s) => s.trim()))

const FED = [
  { name: 'worker from a queue', self: { id: 'w', kind: 'worker', file: 'w.py', settings: { source: 'q' } }, by: { id: 'q', kind: 'queue', file: 'q.yaml' }, text: 'queues:\n  q: {}\n', send: ['from katta import queue\nq = queue("q")', 'q.send_message(MessageBody="hello")'] },
  { name: 'worker from a stream', self: { id: 'w', kind: 'worker', file: 'w.py', settings: { source: 'q' } }, by: { id: 'q', kind: 'event-stream', file: 'q.yaml', settings: { partitions: 2 } }, text: 'topics:\n  q:\n    retention_hours: 24\n', send: ['from katta import stream\nq = stream("q")', 'q.send(key="k", value="hello")'] },
  { name: 'function from a queue', self: { id: 'w', kind: 'function', file: 'w.py', settings: { trigger: 'queue', source: 'q' } }, by: { id: 'q', kind: 'queue', file: 'q.yaml' }, text: 'queues:\n  q: {}\n', send: ['from katta import queue\nq = queue("q")', 'q.send_message(MessageBody="hello")'] },
  { name: 'function from a topic', self: { id: 'w', kind: 'function', file: 'w.py', settings: { trigger: 'pubsub' } }, by: { id: 'q', kind: 'pubsub', file: 'q.yaml' }, text: 'topics:\n  q:\n    subscriptions:\n      - to: w\n', send: ['from katta import topic\nq = topic("q")', 'q.publish(Message="hello")'], down: true },
  { name: 'function on a schedule', self: { id: 'w', kind: 'function', file: 'w.py', settings: { trigger: 'schedule' } }, by: { id: 'q', kind: 'scheduler', file: 'q.yaml' }, text: 'schedules:\n  s:\n    cron: "* * * * *"\n    target: w\n    payload: {job: nightly}\n', send: ['', 'pass'], down: true, advance: 70000 },
]

for (const f of FED) {
  test(`${f.name}: what the note says the handler is handed is there`, async () => {
    const parts = [{ stem: 'a', block: 'server', name: 'a', serves: [] }, { stem: 'w', block: f.self.kind, name: 'w', serves: [] }, { stem: 'q', block: f.by.kind, name: 'q' }]
    const arrow = { from: 'q', to: 'w' }
    const note = drawingNotes({ parts, arrows: [arrow], endpoints: [] }).of('w').lines
    const found = expressions(note)
    assert.ok(found.length, note.join('\n'))
    const signature = f.self.kind === 'worker' ? 'def on_message(msg):' : 'def handler(event, context=None):'
    const { deliveries } = await design({
      parts: [A, f.self, f.by],
      arrows: [...(f.send[0] ? [{ from: 'a', to: 'q' }] : []), arrow],
      files: { 'a.py': router(f.send[0], [f.send[1], 'return {}']), 'q.yaml': f.text, 'w.py': `${signature}\n    print("seen", ${found.map((e) => `repr(${e})`).join(', ')})\n` },
    }, { advance: f.advance ?? 3000 })
    const logs = deliveries.flatMap((d) => d.logs || []).join('\n')
    assert.deepEqual(deliveries.map((d) => d.error).filter(Boolean), [])
    assert.match(logs, /seen/)
    if (f.name !== 'function on a schedule') assert.match(logs, /hello/)
    else assert.match(logs, /nightly/)
  })
}

test('an HTTP call to a function is handed what the note says, and its answer goes back', async () => {
  const note = drawingNotes({ parts: [{ stem: 'a', block: 'api-gateway', name: 'a' }, { stem: 'f', block: 'function', name: 'f', serves: [] }], arrows: [{ from: 'a', to: 'f' }], endpoints: [] }).of('f').lines
  const found = expressions(note)
  const answer = note.find((l) => l.trim().startsWith('return ')).trim()
  const { trace } = await design({
    parts: [{ id: 'a', kind: 'api-gateway', file: 'a.yaml' }, { id: 'f', kind: 'function', file: 'f.py' }], arrows: [{ from: 'a', to: 'f' }],
    files: { 'a.yaml': 'api_gateway:\n  routes:\n    - route: "GET /x/{id}"\n      target: f\n', 'f.py': `def handler(event, context=None):\n    print(${found.join(', ')})\n    ${answer}\n` },
  })
  assert.equal(trace.error, null, trace.error?.message)
  assert.equal(trace.response.status_code, 200)
  assert.equal(trace.response.body, 'text')
})

// ---- what a settings or schema file may say: every block of example lines is a file that builds ------------------------------------------------------------

const YAML_KINDS = ['data-warehouse', 'monitoring', 'ml-model', 'secrets', 'identity', 'realtime-gateway', 'notification', 'file-storage', 'graph-database', 'time-series-database', 'vector-database', 'workflow', 'cache', 'queue', 'pubsub', 'event-stream', 'key-value-store', 'document-database', 'object-storage', 'search-engine', 'scheduler', 'external-service', 'load-balancer', 'api-gateway', 'cdn', 'waf', 'dns', 'sql-database', 'wide-column-database', 'coordination-service']
const EXT = { 'data-warehouse': 'sql', 'sql-database': 'sql', 'wide-column-database': 'cql' }
const TARGET = { workflow: 'function', pubsub: 'queue', scheduler: 'function', 'load-balancer': 'server', 'api-gateway': 'server', cdn: 'server', dns: 'server' }

// The example lines of one kind's note, as the file they make
function exampleFile(kind, targetKind) {
  const parts = [{ stem: 'thing', block: kind, name: 'thing' }, ...(targetKind ? [{ stem: 'next', block: targetKind, name: 'next', serves: [] }] : [])]
  const { lines } = drawingNotes({ parts, arrows: targetKind ? [{ from: 'thing', to: 'next' }] : [], endpoints: [] }).of('thing')
  return `${lines.filter((l) => l.startsWith('  ')).map((l) => l.slice(2)).join('\n')}\n`
}

async function builds(kind, text, targetKind = null) {
  const runtime = await K.getPythonRuntime()
  const file = `thing.${EXT[kind] || 'yaml'}`
  const next = targetKind ? { id: 'next', kind: targetKind, file: `next.${targetKind === 'queue' ? 'yaml' : 'py'}` } : null
  const nextText = targetKind === 'queue' ? 'queues:\n  next: {}\n' : targetKind === 'function' ? 'def handler(event, context=None):\n    pass\n' : 'from katta import APIRouter\nrouter = APIRouter()\n'
  const canvas = { parts: [{ id: 'thing', kind, file }, ...(next ? [next] : [])], arrows: next ? [{ from: 'thing', to: 'next' }] : [] }
  const built = await buildDesign({ canvas, files: { [file]: text, ...(next ? { [next.file]: nextText } : {}) }, problem: null, runtime, latency: K.loadLatencyTable(), seed: 1 })
  assert.deepEqual(built.errors.map((e) => e.message), [], `${kind}:\n${text}`)
}

for (const kind of YAML_KINDS) {
  test(`${kind}: the settings the note lists build, with and without a part to send on to`, async () => {
    await builds(kind, exampleFile(kind, TARGET[kind]), TARGET[kind])
    await builds(kind, exampleFile(kind, null))
  })
}

test('every column type, cache policy and search field type the notes list is taken', async () => {
  await builds('sql-database', `CREATE TABLE t (\n  id TEXT PRIMARY KEY,\n${SQL_TYPES.filter((t) => t !== 'SERIAL').map((t, i) => `  c${i} ${t}`).join(',\n')}\n);\n`)
  await builds('sql-database', 'CREATE TABLE t (id SERIAL PRIMARY KEY);\n')
  await builds('wide-column-database', `CREATE TABLE t (\n  id text PRIMARY KEY,\n${CQL_TYPES.map((t, i) => `  c${i} ${t}`).join(',\n')}\n);\n`)
  for (const policy of POLICIES) await builds('cache', `maxmemory: 1gb\nmaxmemory-policy: ${policy}\n`)
  for (const type of ['text', 'keyword', 'integer', 'float', 'date', 'boolean', 'geo_point']) await builds('search-engine', `indexes:\n  thing:\n    fields:\n      name: {type: ${type}}\n`)
})

// Why (seen in the browser): two callers on a balancer read "your callers (main.py); your callers (main.py)"
test('several callers of one part are named once', () => {
  const { drawingNotes } = require('../judge2/lld/notes')
  const lines = drawingNotes({ parts: [{ stem: 'c1', block: 'client' }, { stem: 'c2', block: 'client' }, { stem: 'lb', block: 'load-balancer', name: 'lb' }], arrows: [{ from: 'c1', to: 'lb' }, { from: 'c2', to: 'lb' }], endpoints: [] }).of('lb').lines
  assert.equal(lines[1], 'Used by: your callers (main.py)')
})

// Why: the note promises that shards and replicas change neither uniqueness nor what a read sees; run against the simulator with those sizes set
for (const [kind, repeat, read] of [
  ['sql-database', [`${NAME}.execute("INSERT INTO items (id, name) VALUES ('a1', 'B')")`, 'UniqueViolation'], `${NAME}.execute("SELECT name FROM items WHERE id = 'a1'").fetchone()[0]`],
  ['document-database', [`${NAME}.insert_one({"_id": "a1", "name": "B"})`, 'DuplicateKeyError'], `${NAME}.find_one({"_id": "a1"})["name"]`],
]) {
  test(`${kind} with shards and replicas: the note says ids stay unique and reads are fresh, and they do`, async () => {
    const sizes = { shards: 4, replicas: 2 }
    const parts = [{ stem: 'app', block: 'server', name: 'app', serves: [] }, { stem: NAME, block: kind, name: NAME, sizes }]
    const notes = drawingNotes({ parts, arrows: [{ from: 'app', to: NAME }], endpoints: [] })
    const said = notes.of('app').parts[NAME].join('\n')
    assert.match(said, /Shards: .* still hold across all shards\./)
    assert.match(said, /Replicas: .* a read after a write still sees it here/)
    // Why: the part's own file says the same, and one copy of a database says neither
    assert.match(notes.of(NAME).lines.join('\n'), /Shards:[\s\S]*Replicas:/)
    assert.doesNotMatch(noteOf(kind).join('\n'), /Shards:|Replicas:/)

    const [, imports, open] = notes.of('app').parts[NAME]
    const insert = kind === 'sql-database' ? `${NAME}.execute("INSERT INTO items (id, name) VALUES ('a1', 'A')")` : `${NAME}.insert_one({"_id": "a1", "name": "A"})`
    const [again, error] = repeat
    // Why by name: the sandbox takes only listed imports, and the class name is what the reader would catch
    const code = `${imports.trim()}\n${open.trim()}\n\ndef handle():\n    ${insert}\n    seen = ${read}\n    try:\n        ${again}\n    except Exception as e:\n        return [seen, type(e).__name__]\n    return [seen, "stored twice"]\n`
    const { result, traces } = await K.runWorld({ code, parts: [{ ...FIXTURES[kind](NAME), sizes }], calls: [{ module: 'app', function: 'handle' }] })
    assert.equal(result.ok, true, JSON.stringify(result.violations))
    assert.equal(traces[0].error, null, traces[0].error?.message)
    assert.deepEqual(traces[0].response, ['A', error])
  })
}

// Why: Cosmos DB keeps ids unique only within a partition, so the generic promise would be false for it
test('a part with its cloud\'s own library does not get the generic words on shards', () => {
  const sizes = { shards: 4, replicas: 2 }
  const parts = [{ stem: 'app', block: 'server', name: 'app', serves: [] }, { stem: NAME, block: 'document-database', name: NAME, component: 'azure.cosmos-db', sizes }]
  const notes = drawingNotes({ parts, arrows: [{ from: 'app', to: NAME }], endpoints: [] })
  assert.doesNotMatch([...notes.of('app').parts[NAME], ...notes.of(NAME).lines].join('\n'), /still hold across all shards/)
})
