// tests: the LLD judge's build and wiring stages, 1 and 2 (plan phase L7, 23-LLD-JUDGE-PLAN.md sections 2 and 4;
// 21-JUDGE-REWRITE.md sections 4.1 and 7.1): one file per part from the canvas, every file parsed and every part's
// file checked by its kind, one ordered list of Compile Errors; then every call in the code, every routing rule and
// every name a part's file gives another part must follow an arrow, each failure a Wiring Error with file, line and
// arrow. The URL shortener's correct designs are read, never changed.
const { test, before } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const YAML = require('yaml')
const { getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')
const { buildDesign } = require('../judge2/lld/build/build')
const { readCanvas, safeName } = require('../judge2/lld/build/canvas')
const { checkWiring } = require('../judge2/lld/wiring/wiring')

before(async () => { await getPythonRuntime() })

const ROOT = path.join(__dirname, '../../content/problems2/url-shortener')
const PROBLEM = YAML.parse(fs.readFileSync(path.join(ROOT, 'problem.yaml'), 'utf8'))
const LATENCY = loadLatencyTable()

// Why the brief's small canvas: both callers into one load balancer, two server copies, the database and (for the
// cache-aside design) the cache; the smallest drawing on which every correct design must build and wire.
const LB_YAML = 'load_balancer:\n  rules:\n    - forward_to: link_server\n  target_groups:\n    link_server: {}\n'
function shortener({ cache = false } = {}) {
  const parts = [
    { id: 'phone', kind: 'client', caller: 'customer' }, { id: 'marketing', kind: 'client', caller: 'marketing' },
    { id: 'lb', kind: 'load-balancer' }, { id: 'link_server', kind: 'server', sizes: { copies: 2 } },
    { id: 'links_db', kind: 'sql-database' },
  ]
  const arrows = [{ from: 'phone', to: 'lb' }, { from: 'marketing', to: 'lb' }, { from: 'lb', to: 'link_server' }, { from: 'link_server', to: 'links_db' }]
  if (cache) { parts.push({ id: 'link_cache', kind: 'cache' }); arrows.push({ from: 'link_server', to: 'link_cache' }) }
  return { parts, arrows }
}
// Why read from the folder: the designs are calibration data (L2), the judge must take them as they are
function designFiles(name) {
  const dir = path.join(ROOT, 'lld/designs', name)
  const files = { 'lb.yaml': LB_YAML }
  for (const f of fs.readdirSync(dir)) if (f !== 'README') files[f] = fs.readFileSync(path.join(dir, f), 'utf8')
  return files
}

// Why one helper: every test builds then, when the build passed, checks the wiring, as the judge's stages do
async function judge({ canvas, files, problem = PROBLEM }) {
  const built = await buildDesign({ canvas, files, problem, runtime: await getPythonRuntime(), latency: LATENCY })
  return { built, wiring: built.ok ? checkWiring(built) : null }
}
const without = (canvas, from, to) => ({ ...canvas, arrows: canvas.arrows.filter((a) => !(a.from === from && a.to === to)) })
const at = (errors) => errors.map((e) => [e.file, e.line])

// Why: L7's "done when" on the problem side: every correct URL shortener design passes build and wiring
test('URL shortener: every correct design builds and wires on the small canvas', async () => {
  for (const name of ['sql-unique-catch', 'sql-on-conflict', 'sql-cache-aside']) {
    const files = designFiles(`correct/${name}`)
    const { built, wiring } = await judge({ canvas: shortener({ cache: 'link_cache.yaml' in files }), files })
    assert.deepStrictEqual(built.errors, [], name)
    assert.deepStrictEqual(wiring, { ok: true, stage: 'wiring', errors: [] }, name)
    assert.deepStrictEqual(built.files, { lb: 'lb.yaml', link_server: 'link_server.py', links_db: 'links_db.sql', ...('link_cache.yaml' in files ? { link_cache: 'link_cache.yaml' } : {}) })
  }
})

// Why: 21 section 4.1: one file per part, its extension by kind; clients are main.py and have none; a part keeps
// the file name it was given (21 section 4.2)
test('the canvas gives one file per part, named after the part, by kind', () => {
  const read = readCanvas({
    parts: [
      { id: 'phone', kind: 'client', caller: 'customer' }, { id: 'API Server', kind: 'server' }, { id: 'jobs', kind: 'worker' },
      { id: 'db', kind: 'sql-database' }, { id: 'chat', kind: 'wide-column-database' }, { id: 'q', kind: 'queue' },
      { id: 'renamed', kind: 'server', file: 'first_name.py' },
    ],
    arrows: [],
  })
  assert.deepStrictEqual(read.errors, [])
  assert.deepStrictEqual(read.parts.map((p) => p.file), ['api_server.py', 'jobs.py', 'db.sql', 'chat.cql', 'q.yaml', 'first_name.py'])
  assert.deepStrictEqual(read.clients, [{ id: 'phone', caller: 'customer' }])
  assert.strictEqual(safeName('2nd db'), 'p_2nd_db')
  const bad = readCanvas({ parts: [{ id: 'a', kind: 'server', file: 'a.yaml' }, { id: 'a', kind: 'cache' }], arrows: [{ from: 'a', to: 'nowhere' }] })
  assert.deepStrictEqual(bad.errors.map((e) => e.message), ['a is a server, so its file ends in .py, not "a.yaml"', 'two parts have the id "a"', 'an arrow {"from":"a","to":"nowhere"} does not join two parts of the canvas'])
})

// Why: 21 section 7.1 stage 1: every file parses, and the reader sees each file's errors, in file and line order,
// in one list (a missing file, a YAML syntax error, a sandbox rule)
test('build: a missing file and every file\'s parse errors, in order', async () => {
  const files = designFiles('correct/sql-unique-catch')
  delete files['links_db.sql']
  files['lb.yaml'] = 'load_balancer:\n  rules: [\n'
  files['link_server.py'] = files['link_server.py'].replace('import re\n', 'import re\nimport os\n') + '\nx = eval("1")\n'
  const { built, wiring } = await judge({ canvas: shortener(), files })
  assert.strictEqual(built.ok, false)
  assert.strictEqual(wiring, null)
  assert.ok(built.errors.every((e) => e.verdict === 'Compile Error'))
  assert.deepStrictEqual(built.errors.map((e) => e.file), ['lb.yaml', 'link_server.py', 'link_server.py', 'links_db.sql'])
  const [lbErr, osErr, evalErr, missing] = built.errors
  assert.match(lbErr.message, /flow sequence/i)
  assert.ok(osErr.line < evalErr.line)
  assert.match(osErr.message, /import os/)
  assert.match(evalErr.message, /eval/)
  assert.match(missing.message, /links_db\.sql is missing: it is the file of links_db \(sql-database\)/)
})

// Why: each part's file is checked against its kind's schema when the world is built (L4 parts), and those findings
// join the same ordered list; an error at import time is a build error too
test('build: each part\'s configuration against its kind\'s schema, ordered by file and line', async () => {
  const files = designFiles('correct/sql-cache-aside')
  files['link_cache.yaml'] = 'maxmemory: lots\nmaxmemory-policy: allkeys-lru\n'
  files['lb.yaml'] = 'load_balancer:\n  timeout_seconds: 30\n  rulez: []\n'
  files['links_db.sql'] = 'CREATE TABLE links (code TEXT PRIMARY KEY);\nCREATE INDEX i ON nothing (x);\n'
  const { built } = await judge({ canvas: shortener({ cache: true }), files })
  assert.strictEqual(built.ok, false)
  assert.deepStrictEqual(built.errors.map((e) => e.file), ['lb.yaml', 'link_cache.yaml', 'links_db.sql'])
  assert.deepStrictEqual(built.errors.map((e) => e.line), [3, 1, 2])
  assert.match(built.errors[0].message, /rulez/)
  assert.match(built.errors[1].message, /lots/)
  // Why: a handler file that fails when imported names its line and is a Compile Error, not a crash
  const broken = designFiles('correct/sql-unique-catch')
  broken['link_server.py'] += '\nboom = 1 // 0\n'
  const imp = await judge({ canvas: shortener(), files: broken })
  assert.deepStrictEqual(imp.built.errors.map((e) => [e.file, e.rule]), [['link_server.py', 'import']])
  assert.match(imp.built.errors[0].message, /ZeroDivisionError/)
})

// Why: 21 section 7.1 stage 2: a call to a part needs an arrow from the calling part; the finding names the file,
// the call's line and the arrow to draw
test('wiring: a call without an arrow names its file, line and the missing arrow', async () => {
  const files = designFiles('correct/sql-cache-aside')
  const { built, wiring } = await judge({ canvas: without(shortener({ cache: true }), 'link_server', 'link_cache'), files })
  assert.strictEqual(built.ok, true)
  const line = files['link_server.py'].split('\n').findIndex((l) => l.includes('redis("link_cache")')) + 1
  assert.deepStrictEqual(wiring.errors, [{
    kind: 'wiring', verdict: 'Wiring Error', file: 'link_server.py', line, column: 8, rule: 'wiring',
    message: "redis('link_cache') in link_server needs an arrow from link_server to link_cache; draw it on the canvas",
    arrow: { from: 'link_server', to: 'link_cache' },
  }])
})

// Why: a name that is no part (or table, or queue) of the right kind is a wiring mistake, and a name made while
// running cannot be checked against the arrows at all
test('wiring: unknown names and names made at run time are refused; module constants are read', async () => {
  const files = designFiles('correct/sql-unique-catch')
  files['link_server.py'] = files['link_server.py']
    .replace('from katta import', 'from katta import kv, queue as q,')
    .replace('db = sql("links_db")', 'DB = "links_db"\ndb = sql(DB)\nsessions = kv("sessions")\njobs = q("jobs")\n\ndef other(name):\n    return sql(name)')
  const { wiring } = await judge({ canvas: shortener(), files })
  assert.deepStrictEqual(wiring.errors.map((e) => e.message), [
    "kv('sessions'): there is no key-value table called 'sessions' on the canvas",
    // Why the client's own name for the alias `q`: the message says which katta client was called
    "queue('jobs'): there is no queue called 'jobs' on the canvas",
    'sql(...) must name its part with text, like sql("name"), so its arrow can be checked',
  ])
})

// Why: a helper module runs inside every part that imports it, so its calls need an arrow from each of them
test('wiring: a helper module\'s calls are checked for every part that imports it', async () => {
  const files = {
    'lb.yaml': 'load_balancer:\n  rules:\n    - forward_to: api\n  target_groups:\n    api: {}\n',
    'api.py': 'from katta import APIRouter\nfrom lib.store import save\nrouter = APIRouter()\n\n@router.post("/links", status_code=201)\ndef create_link(body: dict):\n    save()\n    return {"code": "abcd", "url": "https://a.example"}\n',
    'lib/store.py': 'from katta import sql\n\ndef save():\n    return sql("links_db")\n',
    'links_db.sql': 'CREATE TABLE links (code TEXT PRIMARY KEY);\n',
  }
  const canvas = {
    parts: [{ id: 'lb', kind: 'load-balancer' }, { id: 'api', kind: 'server' }, { id: 'links_db', kind: 'sql-database' }],
    arrows: [{ from: 'lb', to: 'api' }],
  }
  const { built, wiring } = await judge({ canvas, files, problem: null })
  assert.deepStrictEqual(built.extraFiles, ['lib/store.py'])
  assert.deepStrictEqual(at(wiring.errors), [['lib/store.py', 4]])
  assert.deepStrictEqual(wiring.errors[0].arrow, { from: 'api', to: 'links_db' })
})

// Why: routing rules in a load balancer's (or gateway's) file must name parts it has arrows to; that is a wiring
// error at the rule's line, not a build error
test('wiring: a routing rule to a part without an arrow', async () => {
  const files = designFiles('correct/sql-unique-catch')
  files['lb.yaml'] = 'load_balancer:\n  rules:\n    - forward_to: link_server\n  target_groups:\n    link_server: {}\n    other: {}\n'
  const canvas = shortener()
  canvas.parts.push({ id: 'other', kind: 'server' })
  files['other.py'] = 'from katta import APIRouter\nrouter = APIRouter()\n'
  const { built, wiring } = await judge({ canvas, files })
  assert.strictEqual(built.ok, true)
  assert.deepStrictEqual(at(wiring.errors), [['lb.yaml', 6]])
  assert.match(wiring.errors[0].message, /'other' is not connected to lb; draw an arrow from lb to it/)
})

// Why: main.py sends each caller to the one part its app's arrow points to (21 section 5); none or two is wiring
test('wiring: a caller with no arrow, or with two, is a main.py wiring error', async () => {
  const files = designFiles('correct/sql-unique-catch')
  const none = await judge({ canvas: without(shortener(), 'marketing', 'lb'), files })
  assert.deepStrictEqual(none.wiring.errors.map((e) => [e.file, e.rule]), [['main.py', 'frontdoor']])
  assert.match(none.wiring.errors[0].message, /caller 'marketing' has no arrow into your design/)
  const two = shortener()
  two.arrows.push({ from: 'phone', to: 'link_server' })
  const out = await judge({ canvas: two, files })
  assert.match(out.wiring.errors[0].message, /the app phone \(caller "customer"\) has arrows to lb, link_server/)
})

// Why: a design with consumers and a scheduler: the parts the next tests break one at a time
function jobsDesign() {
  return {
    canvas: {
      parts: [
        { id: 'jobs_q', kind: 'queue' }, { id: 'dlq_q', kind: 'queue' },
        { id: 'resize', kind: 'function', settings: { trigger: 'queue', source: 'jobs_q', timeout_seconds: 20 } },
        { id: 'mailer', kind: 'worker', settings: { source: 'dlq_q' } },
        { id: 'cron', kind: 'scheduler' },
      ],
      arrows: [{ from: 'jobs_q', to: 'resize' }, { from: 'dlq_q', to: 'mailer' }, { from: 'jobs_q', to: 'dlq_q' }, { from: 'cron', to: 'jobs_q' }, { from: 'cron', to: 'dlq_q' }],
    },
    files: {
      'jobs_q.yaml': 'queues:\n  jobs:\n    visibility_timeout_seconds: 30\n    dead_letter: { queue: jobs_dlq }\n',
      'dlq_q.yaml': 'queues:\n  jobs_dlq: {}\n',
      'resize.py': 'def handler(event, context):\n    return None\n',
      'mailer.py': 'def on_message(msg):\n    return None\n',
      'cron.yaml': 'schedules:\n  nightly:\n    cron: "0 3 * * *"\n    target: jobs\n    dead_letter: jobs_dlq\n',
    },
  }
}

// Why: the base of the next tests must itself pass, or a failure there would prove nothing
test('wiring: the consumers-and-scheduler design builds and wires', async () => {
  const { built, wiring } = await judge({ ...jobsDesign(), problem: null })
  assert.deepStrictEqual(built.errors, [])
  assert.deepStrictEqual(wiring.errors, [])
})

// Why: 24 Decision 13: a queue-fed function whose timeout is longer than the queue's visibility timeout is refused
// on the queue -> function arrow; the finding points at the queue's setting to raise
test('wiring: queue -> function runs check_queue_timeout', async () => {
  const d = jobsDesign()
  d.canvas.parts[2].settings.timeout_seconds = 45
  const { wiring } = await judge({ ...d, problem: null })
  assert.deepStrictEqual(at(wiring.errors), [['jobs_q.yaml', 3]])
  assert.match(wiring.errors[0].message, /function 'resize' has timeout_seconds 45, longer than the visibility timeout of queue 'jobs' \(30 s\)/)
})

// Why: a consumer reads its source along an arrow from it, as messages flow
test('wiring: a worker reading a queue it has no arrow from', async () => {
  const d = jobsDesign()
  const { wiring } = await judge({ canvas: without(d.canvas, 'dlq_q', 'mailer'), files: d.files, problem: null })
  assert.deepStrictEqual(wiring.errors.map((e) => [e.file, e.arrow]), [['mailer.py', { from: 'dlq_q', to: 'mailer' }]])
})

// Why: a schedule's target and dead letter, and a queue's dead-letter queue in another queue part, each need the
// arrow that their messages travel
test('wiring: a schedule target, a schedule dead letter and a dead-letter queue without arrows', async () => {
  const d = jobsDesign()
  let canvas = without(d.canvas, 'cron', 'jobs_q')
  canvas = without(canvas, 'cron', 'dlq_q')
  canvas = without(canvas, 'jobs_q', 'dlq_q')
  const { wiring } = await judge({ canvas, files: d.files, problem: null })
  assert.deepStrictEqual(wiring.errors.map((e) => [e.file, e.line, e.arrow.from, e.arrow.to]), [
    ['cron.yaml', 4, 'cron', 'jobs_q'], ['cron.yaml', 5, 'cron', 'dlq_q'], ['jobs_q.yaml', 4, 'jobs_q', 'dlq_q'],
  ])
})

// Why: a schedule's target and a dead letter must exist and be of the right kind; that too is wiring, at its line
test('wiring: a dead letter that is not a queue, and a target that is not on the canvas', async () => {
  const d = jobsDesign()
  d.files['cron.yaml'] = 'schedules:\n  nightly:\n    cron: "0 3 * * *"\n    target: nothing_here\n  weekly:\n    cron: "0 3 * * 1"\n    target: jobs\n    dead_letter: resize\n'
  const { built, wiring } = await judge({ ...d, problem: null })
  assert.strictEqual(built.ok, true)
  assert.deepStrictEqual(at(wiring.errors), [['cron.yaml', 4]])
  assert.match(wiring.errors[0].message, /target 'nothing_here' is not a function, queue or topic on the canvas/)
  d.files['cron.yaml'] = 'schedules:\n  weekly:\n    cron: "0 3 * * 1"\n    target: jobs\n    dead_letter: resize\n'
  const dl = await judge({ ...d, problem: null })
  assert.match(dl.wiring.errors[0].message, /dead_letter 'resize' is not a queue on the canvas/)
  // Why: a queue's dead-letter queue that no queue file declares is a wiring error at the naming line
  d.files['cron.yaml'] = 'schedules: {}\n'
  d.files['jobs_q.yaml'] = 'queues:\n  jobs:\n    dead_letter: { queue: nowhere }\n'
  const q = await judge({ ...d, problem: null })
  assert.deepStrictEqual(at(q.wiring.errors), [['jobs_q.yaml', 3]])
  assert.match(q.wiring.errors[0].message, /dead-letter queue 'nowhere' is not declared in any queue file/)
})
