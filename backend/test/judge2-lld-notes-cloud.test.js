// The cloud rows of the notes and starting files (judge2/lld/cloud/starter.js): every line they put in a reader's file is run against the real simulators,
// with the part drawn as that service, so a change of a library that makes one wrong fails here.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const K = require('./judge2LldKit')
const { buildDesign } = require('../judge2/lld/build/build')
const { drawingNotes } = require('../judge2/lld/notes')
const { CLOUDS } = require('../judge2/lld/cloud/starter')
const { completeText, OUT } = require('../scripts/cloud-ops/complete')
const { canvasFromDrawing } = require('../judge2/lld/submit/drawing')
const COMPONENTS = require('../../content/components.json').components

const indent = (lines, by = '    ') => lines.map((l) => by + l).join('\n')
const code = (l) => l.trim().split('   #')[0]

// Why from the catalog: the block a component is drawn as decides the part's simulator and the generic client that also works
const blockOf = (component) => COMPONENTS.find((c) => c.id === component).block
const SERVICES = Object.keys(CLOUDS).filter((c) => CLOUDS[c].open)

const NAME = 'store_one'
// Why a second part for some: a Cloud Tasks queue sends to a server, and a Cloud Scheduler job to a queue; their calls need that target to exist
const sinkOf = (component) => ({
  queue: CLOUDS[component].target && { stem: 'sink', block: 'server', name: 'sink', serves: [] },
  scheduler: { stem: 'sink', block: 'queue', name: 'sink' },
})[blockOf(component)] || null

// a server `app` with an arrow to one part drawn as `component`
const graph = (component) => {
  const sink = sinkOf(component)
  return drawingNotes({
    parts: [{ stem: 'app', block: 'server', name: 'app', serves: [] }, { stem: NAME, block: blockOf(component), component, name: NAME }, ...(sink ? [sink] : [])],
    arrows: [{ from: 'app', to: NAME }, ...(sink ? [{ from: NAME, to: 'sink' }] : [])],
    endpoints: [],
  })
}

// The part with the file it starts from: the row's own, else the generic one of its block under the name the service allows
const GENERIC = {
  'key-value-store': (n) => `tables:\n  ${n}:\n    partition_key: {name: id, type: S}\n`,
  'object-storage': (n) => `buckets:\n  ${n}:\n    versioning: false\n`,
  'event-stream': (n) => `topics:\n  ${n}:\n    retention_hours: 24\n`,
  pubsub: (n) => `topics:\n  ${n}:\n    subscriptions: []\n`,
  queue: (n) => `queues:\n  ${n}: {}\n`,
  scheduler: () => 'schedules:\n  nightly:\n    cron: "0 3 * * *"\n    target: sink\n    payload: {job: nightly}\n',
  'wide-column-database': (n) => `CREATE TABLE ${n} (row_key text PRIMARY KEY, cf text);\n`,
  'sql-database': () => 'CREATE TABLE items (id TEXT PRIMARY KEY, name TEXT);\n',
  secrets: () => 'secrets:\n  db_password: sample-password\n',
  'realtime-gateway': () => '',
  'file-storage': () => '',
  workflow: () => 'StartAt: Start\nStates:\n  Start: {Type: Pass, End: true}\n',
  identity: () => '',
  'ml-model': () => '',
  monitoring: () => '',
  notification: () => '',
  'vector-database': () => 'collections:\n  articles: {dimension: 3, metric: cosine}\n',
  'time-series-database': () => 'buckets:\n  metrics: {retention: 30d}\n',
  'data-warehouse': () => 'CREATE TABLE events (name text);',
  'graph-database': () => '',
}
const MAKERS = { 'object-storage': K.blobPart, 'key-value-store': K.kvPart, 'document-database': K.docsPart, 'search-engine': K.searchPart, queue: K.queuePart, pubsub: K.topicPart, 'event-stream': K.streamPart, 'wide-column-database': K.cqlPart, 'sql-database': K.sqlPart, scheduler: (n, text) => ({ ...K.kvPart(n, text), kind: 'scheduler' }), secrets: K.secretsPart, 'realtime-gateway': K.realtimePart, 'file-storage': K.filesPart, workflow: K.workflowPart, identity: K.identityPart, 'ml-model': K.mlPart, monitoring: K.monitoringPart, notification: K.notificationPart, 'vector-database': K.vectorPart, 'time-series-database': K.timeseriesPart, 'data-warehouse': K.warehousePart, 'graph-database': K.graphPart }
const fixture = (component) => {
  const block = blockOf(component)
  const notes = graph(component)
  const own = notes.start(NAME).settings
  const text = own ? `${own.lines.join('\n')}\n` : GENERIC[block](notes.nameOf(NAME))
  return { ...MAKERS[block](NAME, text), component }
}

// Runs the note's own import and open lines, then `body` in a fresh world with the part, after `actions` on it
// the parts of a note's graph beside the one it is about
const beside = (component) => {
  const sink = sinkOf(component)
  if (!sink) return []
  return sink.block === 'server' ? [{ name: 'sink', kind: 'server' }] : [K.queuePart('sink', 'queues:\n  sink: {}\n')]
}

async function inWorld(component, body, actions = [], head = null) {
  const [, imports, open] = graph(component).of('app').parts[NAME]
  const source = `${(head || [imports, open]).map((l) => l.trim()).join('\n')}\n\ndef handle():\n${indent(body)}\n`
  const { result, traces } = await K.runWorld({ code: source, parts: [fixture(component), ...beside(component)], calls: [{ module: 'app', function: 'handle', actions }] })
  assert.equal(result.ok, true, JSON.stringify(result.violations))
  return traces[0]
}

// Why: a Kusto query names a table, and only a write makes one, so these rows run against a database that has been written to
const SEED = { 'azure.data-explorer': ['from katta import timeseries, Point', 'timeseries("store_one").write("metrics", Point("cpu").tag("host", "a").field("value", 1))'] }

// Why: a row under a component the catalog does not have would never be used
test('every row with a library is a component of the catalog, under the block its kind has', () => {
  assert.ok(SERVICES.length >= 8)
  for (const component of Object.keys(CLOUDS)) assert.ok(blockOf(component), component)
})

for (const component of SERVICES) {
  const notes = graph(component)
  const name = notes.nameOf(NAME)
  const row = CLOUDS[component]
  const rows = row.rows(NAME, name, { target: 'sink' }).map(([line]) => line)

  test(`${component}: the starting line is the note's, and the note's calls run as written`, async () => {
    const note = notes.of('app').parts[NAME]
    const start = notes.start('app').clients[NAME]
    assert.equal(note[2].trim(), start.line)
    for (const word of start.names) assert.ok(note[1].includes(word), word)
    for (const line of rows) assert.ok(note.join('\n').includes(line), line)
    const trace = await inWorld(component, [...(SEED[component] || []), ...rows])
    assert.equal(trace.error, null, trace.error?.message)
    // Why a part call each: a row that never reaches the part would prove nothing
    assert.ok(trace.hops.filter((h) => h.part === NAME).length >= rows.length)
  })

  if (row.block) {
    test(`${component}: the note's block of lines runs as written`, async () => {
      const lines = row.block(NAME, name)
      for (const line of lines) assert.ok(notes.of('app').parts[NAME].join('\n').includes(line), line)
      // Why something is sent first: a receive loop over an empty queue runs none of its lines
      const trace = await inWorld(component, [rows[0], ...lines])
      assert.equal(trace.error, null, trace.error?.message)
    })
  }

  for (const [word, action, names] of [['down', { part: NAME, action: 'kill' }, row.down], ['too slow', { part: NAME, action: 'slow', args: { extra_ms: 200000 } }, row.slow]].filter((f) => f[2])) {
    test(`${component}: when it is ${word}, each call raises an error the note names`, async () => {
      // Why the raise after a report: the SDK's send_each calls put a failure into each message's response instead of raising
      const body = rows.flatMap((line, i) => ['try:', `    ${line}`, ...(line.startsWith('report = ') ? ['    if report.failure_count: raise report.responses[0].exception'] : []), `    r${i} = "no error"`, `except (${names.join(', ')}) as e:`, `    r${i} = type(e).__name__`])
      const trace = await inWorld(component, [...body, `return [${rows.map((_, i) => `r${i}`).join(', ')}]`], [action])
      assert.equal(trace.error, null, trace.error?.message)
      assert.equal(trace.response.filter((r) => r === 'no error').length, 0, JSON.stringify(trace.response))
    })
  }

  // katta has no client of its own for a scheduler
  // Why KMS rotates and does not read: key material never leaves Cloud KMS, so the generic read is refused there
  // Why not a trace store: it holds spans only, so katta's monitoring() has no call for it and the note names none
  if (blockOf(component) !== 'scheduler' && CLOUDS[component].generic !== false) test(`${component}: the generic client the note names works on the part too`, async () => {
    const also = notes.of('app').parts[NAME].find((l) => l.includes('Also works:')).split('Also works: ')[1]
    const [imports, open] = also.split('; ')
    const key = component.startsWith('azure.') ? '{"PartitionKey": "a", "RowKey": "1"}' : '{"id": "a"}'
    const call = { 'object-storage': 'list_objects_v2()', 'key-value-store': `get_item(Key=${key})`, queue: 'send_message(MessageBody="x")', pubsub: 'publish(Message="x")', 'event-stream': 'send(value="x").get()', 'document-database': 'find_one({})', 'wide-column-database': `execute("SELECT * FROM ${name} WHERE row_key = %s", ("a1",))`, 'search-engine': `search(index="${name}", body={})`, 'sql-database': 'execute("SELECT 1")', secrets: component === 'gcp.cloud-kms' ? 'rotate_secret(SecretId="db_password")' : component.startsWith('azure.') ? 'get_secret_value(SecretId="db-password")' : 'get_secret_value(SecretId="db_password")', workflow: 'start_execution()', identity: 'sign_up("asha", "sample-password")', 'realtime-gateway': 'send_to_all("x")', 'file-storage': 'listdir()', 'ml-model': 'generate("hi")', monitoring: component === 'gcp.cloud-logging' ? 'log("INFO", "x")' : 'gauge("g", 1)', notification: 'send_sms("+14155550100", "x")', 'vector-database': 'Index("articles").describe_index_stats()', 'time-series-database': 'write("metrics", {"measurement": "cpu", "fields": {"value": 1}})', 'data-warehouse': 'query("SELECT 1 AS n")', 'graph-database': 'session().run("MATCH (n) RETURN count(n)")' }[blockOf(component)]
    const trace = await inWorld(component, [`${NAME}.${call}`], [], [imports, open])
    assert.equal(trace.error, null, trace.error?.message)
  })
}

// Why: the words after each call are a promise about what it returns
test('what the notes say comes back does come back', async () => {
  const value = async (component, then) => {
    const rows = CLOUDS[component].rows(NAME, graph(component).nameOf(NAME)).map(([line]) => line)
    const trace = await inWorld(component, [...rows.slice(0, then.after), `return ${then.read}`])
    assert.equal(trace.error, null, trace.error?.message)
    return trace.response
  }
  assert.equal(await value('azure.blob-storage', { after: 2, read: 'data.decode()' }), 'hello')
  assert.equal(await value('azure.table-storage', { after: 2, read: 'row["n"]' }), 1)
  assert.equal(await value('azure.table-storage', { after: 4, read: 'rows[0]["n"]' }), 2)
  assert.equal(await value('azure.cosmos-db', { after: 3, read: '[item["name"], items[0]["id"]]' }).then(String), 'Asha,a1')
  assert.equal(await value('azure.ai-search', { after: 3, read: 'doc["name"]' }), 'Asha')
  assert.equal(await value('gcp.cloud-storage', { after: 3, read: '[data.decode(), names]' }).then(String), 'hello,a1.txt')
  assert.equal(await value('gcp.firestore', { after: 4, read: '[doc["name"], names]' }).then(String), 'Asha,a1')
  assert.equal(await value('gcp.agent-search', { after: 3, read: 'doc["title"]' }), 'Asha')
  assert.equal(await value('gcp.spanner', { after: 3, read: '[row[0], rows[0][1]]' }).then(String), 'Asha,Asha')
  assert.equal(await value('gcp.bigtable', { after: 4, read: '[row.get_cells("cf", "name")[0].value.decode(), [r.row_key.decode() for r in rows]]' }).then(String), 'Asha,a1')
})

// ---- the files --------------------------------------------------------------------------------------------------------

// The example lines of a file's own note, built as that file of a part of this service
for (const component of SERVICES) {
  const block = blockOf(component)
  if (!['key-value-store', 'document-database', 'search-engine', 'queue', 'wide-column-database'].includes(block)) continue
  const ext = block === 'wide-column-database' ? 'cql' : 'yaml' 
  test(`${component}: the settings the file's note lists build`, async () => {
    const notes = drawingNotes({ parts: [{ stem: 'thing', block, component, name: 'thing' }], arrows: [], endpoints: [] })
    const text = `${notes.of('thing').lines.filter((l) => l.startsWith('  ')).map((l) => l.slice(2)).join('\n')}\n`
    assert.ok(text.includes(ext === 'cql' ? `CREATE TABLE ${notes.nameOf('thing')} (` : `  ${notes.nameOf('thing')}:`), text)
    const built = await buildDesign({ canvas: { parts: [{ id: 'thing', kind: block, component, file: `thing.${ext}` }], arrows: [] }, files: { [`thing.${ext}`]: text }, problem: null, runtime: await K.getPythonRuntime(), latency: K.loadLatencyTable(), seed: 1 })
    assert.deepEqual(built.errors.map((e) => e.message), [], text)
  })
}

// Why: the simulators accept more than Azure does, so only this holds a name to the real rules
test('names inside a part are ones the service allows', () => {
  const named = (component, stem) => drawingNotes({ parts: [{ stem, block: blockOf(component), component, name: stem }], arrows: [], endpoints: [] }).nameOf(stem)
  assert.equal(named('azure.table-storage', 'link_counts_2'), 'linkCounts2')
  assert.equal(named('azure.table-storage', 'ab'), 'abTable')
  for (const [component, stem, name] of [['azure.queue-storage', 'click_jobs', 'click-jobs'], ['azure.event-grid', 'link_news', 'link-news'], ['azure.ai-search', 'link_index', 'link-index'], ['azure.blob-storage', 'qr', 'qr-files'], ['azure.cosmos-db', 'link_docs', 'link_docs'], ['azure.service-bus', 'click_jobs', 'click_jobs']]) {
    assert.equal(named(component, stem), name, component)
  }
  for (const [component, stem, name] of [['gcp.cloud-storage', 'qr', 'qr-files'], ['gcp.cloud-tasks', 'click_jobs', 'click-jobs'], ['gcp.eventarc', 'link_news', 'link-news'], ['gcp.firestore', 'link_docs', 'link_docs'], ['gcp.bigtable', 'link_rows', 'link_rows']]) {
    assert.equal(named(component, stem), name, component)
  }
})

// ---- what a worker or an app is handed: whole designs through the real build ---------------------------------------------

const PROBLEM = { endpoints: [{ method: 'GET', path: '/x/{id}', called_by: ['c'], response: { status: 200, body: { type: 'object', fields: {} } } }], callers: [{ id: 'c', name: 'C' }] }

// Builds the drawing as Submit does, sends one request to the server and moves the clock; returns what the handlers printed
async function design({ drawing, names, files }, { wait = 3000, path = '/x/1', first = true } = {}) {
  const runtime = await K.getPythonRuntime()
  const latency = K.loadLatencyTable()
  const { canvas, error } = canvasFromDrawing({ drawing, names, blockOf })
  assert.equal(error, undefined)
  const built = await buildDesign({ canvas, files, problem: PROBLEM, runtime, latency, seed: 1 })
  assert.equal(built.ok, true, JSON.stringify(built.errors))
  const python = Object.fromEntries(Object.entries(built.workspace.python).map(([p, m]) => [p, m.source]))
  const steps = [...(first ? [{ send: { method: 'GET', path, caller: 'c' } }] : []), { advance_ms: wait }]
  const out = runtime.runTest({ seed: 1, files: python, parts: built.parts, latency, frontdoor: built.frontdoor, meter: true, steps })
  const trace = first ? out.steps[0].trace : null
  const deliveries = out.steps.at(-1).deliveries
  assert.deepEqual([trace?.error ?? null, ...deliveries.map((d) => d.error).filter(Boolean)], [null])
  return { trace, deliveries, logs: deliveries.flatMap((d) => d.logs || []).join('\n') }
}

// A server, one source of one service and a worker or app reading it: the notes' graph, the drawing and the names
const fed = (component, kind, readerComponent = null) => {
  const block = blockOf(component)
  const reader = { id: 'w', kind: readerComponent || kind, stem: 'w', block: kind }
  const parts = [{ stem: 'a', block: 'server', name: 'a', serves: ['GET /x/{id}'] }, { stem: 'q', block, component, name: 'q' }, { stem: 'w', block: kind, component: readerComponent, name: 'w', serves: [] }]
  const arrows = [{ from: 'a', to: 'q' }, { from: 'q', to: 'w' }]
  const notes = drawingNotes({ parts: [...parts, { stem: 'client:c', block: 'client' }], arrows: [{ from: 'client:c', to: 'a' }, ...arrows], endpoints: PROBLEM.endpoints })
  const drawing = {
    parts: [{ id: 'cl', kind: 'client', caller: 'c' }, { id: 'a', kind: 'server' }, { id: 'q', kind: component }, { id: 'w', kind: reader.kind }],
    arrows: [{ from: 'cl', to: 'a' }, ...arrows],
  }
  return { notes, drawing, names: { a: 'a', q: 'q', w: 'w' } }
}
// the server sends what the note's first call sends, with the starting line
const sender = (notes, component) => {
  const client = notes.start('a').clients.q
  const call = CLOUDS[component].rows('q', notes.nameOf('q'), { target: 'w' })[0][0]
  return [`from katta import APIRouter`, `from ${client.module} import ${client.names.join(', ')}`, 'router = APIRouter()', client.line, '', '@router.get("/x/{id}")', 'def x(id: str):', `    ${call}`, '    return {}', ''].join('\n')
}
const sourceFile = (notes, component) => `${(notes.start('q').settings?.lines ?? GENERIC[blockOf(component)](notes.nameOf('q')).trimEnd().split('\n')).join('\n')}\n`
// the event grid's subscription is the reader's, as the starting file has it
const subscribed = (text, component) => (blockOf(component) === 'pubsub' ? text.replace('subscriptions: []', 'subscriptions:\n      - to: w') : text)

// Why the expressions of the note itself: each is printed by the handler the judge calls, so a changed message shape fails here
const expressions = (lines) => lines.filter((l) => /^ {2}(msg\b|event\b|str\(msg\)|timer\b|req\b|request\b|cloud_event\b|base64\.)/.test(l)).flatMap((l) => code(l).split(', '))

for (const component of Object.keys(CLOUDS).filter((c) => CLOUDS[c].worker)) {
  test(`${component}: a worker is handed the message its note describes`, async () => {
    const d = fed(component, 'worker')
    const start = d.notes.start('w')
    const found = expressions(d.notes.of('w').lines)
    assert.ok(found.length >= 2)
    const worker = `from ${start.worker.module} import ${start.worker.type}\n\ndef on_message(msg: ${start.worker.type}):\n    print(type(msg).__name__, ${found.map((e) => `repr(${e})`).join(', ')})\n`
    const { logs } = await design({ ...d, files: { 'a.py': sender(d.notes, component), 'q.yaml': sourceFile(d.notes, component), 'w.py': worker } })
    assert.ok(logs.startsWith(start.worker.type), logs)
    assert.match(logs, /hello/)
  })
}

// The app a function part starts as, with each function printing what its note names
const appSource = (app, found) => ['import base64', app.imports, app.setup, '', ...[...app.routes, ...app.feeds, ...(app.timer ? [app.timer] : [])].flatMap((f) => [
  f.decorator, `def ${f.name ?? 'route'}(${f.param}):`, `    print(${found.map((e) => `repr(${e})`).join(', ')})`,
  ...(f.returns ? ['    return func.HttpResponse("ok")'] : []), ...(f.param === 'request' ? ['    return "ok"'] : []), '',
])].join('\n')

for (const component of Object.keys(CLOUDS).filter((c) => CLOUDS[c].trigger)) {
  test(`${component}: a function app reads it, handed what its note describes`, async () => {
    const d = fed(component, 'function', CLOUDS[component].module === 'katta.gcp' ? 'gcp.cloud-run-functions' : 'azure.functions')
    const { app } = d.notes.start('w')
    // one function for the feed: an event one, or the HTTP one a task arrives at
    assert.equal(app.feeds.length + app.routes.length, 1)
    const found = expressions(d.notes.of('w').lines)
    assert.ok(found.length >= 2, d.notes.of('w').lines.join('\n'))
    const { logs } = await design({ ...d, files: { 'a.py': sender(d.notes, component), 'q.yaml': subscribed(sourceFile(d.notes, component), component), 'w.py': appSource(app, found) } })
    assert.match(logs, /hello|a1/)
  })
}

// Why: HTTP and timer functions have no feed, so the loop above never runs them
test('a function app reached over HTTP and by a schedule builds from its starting parts and is handed what its note says', async () => {
  const parts = [{ stem: 'tick', block: 'scheduler', name: 'tick' }, { stem: 'w', block: 'function', component: 'azure.functions', name: 'w', serves: ['GET /x/{id}'] }, { stem: 'client:c', block: 'client' }]
  const arrows = [{ from: 'client:c', to: 'w' }, { from: 'tick', to: 'w' }]
  const notes = drawingNotes({ parts, arrows, endpoints: PROBLEM.endpoints })
  const { app } = notes.start('w')
  assert.deepEqual([app.routes.length, app.feeds.length, app.timer.name], [1, 0, 'on_schedule'])
  const drawing = { parts: [{ id: 'cl', kind: 'client', caller: 'c' }, { id: 'tick', kind: 'scheduler' }, { id: 'w', kind: 'azure.functions' }], arrows: [{ from: 'cl', to: 'w' }, { from: 'tick', to: 'w' }] }
  const lines = notes.of('w').lines
  const route = app.routes[0]
  const source = [app.imports, app.setup, '', route.decorator, `def route(${route.param}):`, `    return func.HttpResponse(" ".join(repr(v) for v in (${expressions(lines).filter((e) => e.startsWith('req')).join(', ')},)))`,
    '', app.timer.decorator, `def ${app.timer.name}(${app.timer.param}):`, `    print("ran", ${expressions(lines).filter((e) => e.startsWith('timer')).join(', ')})`, ''].join('\n')
  const yaml = `${notes.start('tick').settings.lines.join('\n')}\n`
  const { trace, logs } = await design({ drawing, names: { tick: 'tick', w: 'w' }, files: { 'tick.yaml': yaml, 'w.py': source } }, { wait: 90000000 })
  assert.equal(trace.response.status_code, 200)
  assert.match(logs, /ran False/)
})

// Why: a Cloud Run function part runs one entry point, so HTTP, a topic and a schedule must arrive at one function
test('a Cloud Run function reached several ways starts as one function named like the part, and builds', async () => {
  const parts = [{ stem: 'tick', block: 'scheduler', name: 'tick' }, { stem: 'news', block: 'pubsub', component: 'gcp.pubsub', name: 'news' }, { stem: 'w', block: 'function', component: 'gcp.cloud-run-functions', name: 'w', serves: ['GET /x/{id}'] }, { stem: 'client:c', block: 'client' }]
  const arrows = [{ from: 'client:c', to: 'w' }, { from: 'news', to: 'w' }, { from: 'tick', to: 'w' }]
  const notes = drawingNotes({ parts, arrows, endpoints: PROBLEM.endpoints })
  const { app } = notes.start('w')
  assert.deepEqual([app.routes.map((f) => f.name), app.feeds, app.timer], [['w'], [], null])
  const drawing = { parts: [{ id: 'cl', kind: 'client', caller: 'c' }, { id: 'tick', kind: 'scheduler' }, { id: 'news', kind: 'gcp.pubsub' }, { id: 'w', kind: 'gcp.cloud-run-functions' }], arrows: [{ from: 'cl', to: 'w' }, { from: 'news', to: 'w' }, { from: 'tick', to: 'w' }] }
  const found = expressions(notes.of('w').lines).filter((e) => e === 'request.method' || e === 'request.path')
  assert.equal(found.length, 2, notes.of('w').lines.join('\n'))
  const yaml = `${notes.start('tick').settings.lines.join('\n')}\n`
  const { trace } = await design({ drawing, names: { tick: 'tick', news: 'news', w: 'w' }, files: { 'tick.yaml': yaml, 'news.yaml': 'topics:\n  news:\n    subscriptions:\n      - to: w\n', 'w.py': appSource(app, found) } })
  assert.equal(trace.response.status_code, 200)
})

// Why: an app with an arrow no trigger can take does not build
test('a part fed by a service with no trigger starts from the plain handler', () => {
  const parts = [{ stem: 'q', block: 'queue', component: 'queue', name: 'q' }, { stem: 'w', block: 'function', component: 'azure.functions', name: 'w', serves: [] }]
  const notes = drawingNotes({ parts, arrows: [{ from: 'q', to: 'w' }], endpoints: [] })
  assert.equal(notes.start('w').app, null)
  assert.match(notes.of('w').lines[0], /^handler runs/)
})

// Why: the shape is read from the reader's own file, so every way of writing a key must be seen, and a comment must not count
test('an edited part, or one next to it, keeps the shape its own file has', () => {
  const shape = (component, block, stem, text, edited = true) => {
    const notes = drawingNotes({ parts: [{ stem, block, component, name: stem, text, edited }], arrows: [], endpoints: [] })
    return [notes.nameOf(stem), Boolean(notes.start(stem).settings || notes.start(stem).app)]
  }
  const table = (text, edited) => shape('azure.table-storage', 'key-value-store', 'link_counts', text, edited)
  const keys = '    partition_key:\n      name: PartitionKey\n      type: S\n    sort_key: {type: S, name: "RowKey"}\n'
  for (const name of ['linkCounts:', '"linkCounts":']) assert.deepEqual(table(`tables:\n  ${name}\n${keys}`), ['linkCounts', true], name)
  // another name, or one only a comment declares
  for (const name of ['# linkCounts:', 'linkCounts2:']) assert.deepEqual(table(`tables:\n  ${name}\n${keys}`), ['link_counts', false], name)
  // the cloud's name with other keys: katta's client, which must still find the table
  assert.deepEqual(table('tables: {linkCounts: {partition_key: {name: id, type: S}}}\n'), ['linkCounts', false])
  // not the reader's, and nothing edited around it: the cloud's, whatever it holds
  assert.deepEqual(table('tables: {}\n', false), ['linkCounts', true])
  assert.deepEqual(table(undefined, false), ['linkCounts', true])
  // a function is its cloud's app when its code makes one, not when a comment names it
  const fn = (text) => shape('azure.functions', 'function', 'w', text)[1]
  assert.equal(fn('app = func.FunctionApp(http_auth_level=func.AuthLevel.ANONYMOUS)\n'), true)
  assert.equal(fn('# app = func.FunctionApp()\ndef handler(event, context=None):\n    pass\n'), false)
})

// Why: an empty route is "not written", not a wrong answer, as an empty handler of a server is
test('an empty route of a function app a caller reaches counts as not written', async () => {
  const { notWritten } = require('../judge2/lld/browser')
  const runtime = await K.getPythonRuntime()
  const canvas = { parts: [{ id: 'client_1', kind: 'client', caller: 'c' }, { id: 'w', kind: 'function', file: 'w.py' }], arrows: [{ from: 'client_1', to: 'w' }] }
  const app = (body) => ({ 'w.py': `from katta.azure import functions as func\napp = func.FunctionApp()\n\n@app.route(route="x/{key}", methods=["GET"])\ndef x(req):\n    ${body}\n` })
  assert.deepEqual(notWritten(runtime, PROBLEM, canvas, app('pass')), ['GET /x/{id}'])
  assert.deepEqual(notWritten(runtime, PROBLEM, canvas, app('return func.HttpResponse("ok")')), [])
})

// Why: the page offers what this file says, so a new method or name must reach it
test('cloud/complete.js is current with the operation lists and the sandbox names', () => {
  assert.equal(fs.readFileSync(OUT, 'utf8'), completeText(), 'run node scripts/cloud-ops/complete.js')
  const { 'katta.azure': azure } = require(OUT)
  assert.ok(azure.names.split(' ').includes('BlobServiceClient'))
  for (const [maker, made] of Object.entries(azure.makes)) {
    const [cls, method] = maker.split('.')
    assert.ok(azure.methods[cls].split(' ').includes(method) && azure.methods[made], maker)
  }
})

// Why: a service with no client in a handler's code must say so where the reader looks, in one line
test('a service with no client in handler code says why in its file\'s note', () => {
  const { NO_CLIENT } = require('../judge2/lld/cloud/starter')
  for (const [component, line] of Object.entries(NO_CLIENT)) {
    const notes = drawingNotes({ parts: [{ stem: 'thing', block: blockOf(component), component, name: 'thing' }], arrows: [], endpoints: [] })
    // a data pipeline's file is code, whose note is about what feeds it
    assert.ok(notes.of('thing').lines.includes(line), component)
    assert.ok(!CLOUDS[component], component)
  }
})
