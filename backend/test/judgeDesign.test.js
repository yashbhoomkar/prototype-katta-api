// Tests of the judge's step 2 (JUDGE.md 5.1 to 5.3, 7.1, 7.2): compile, wiring, correctness and the verdict built from them.
// They run real Python because the facts about each file are read from the same ast the checker walks; each test runs a whole design through judgeDesign.
const test = require('node:test')
const assert = require('node:assert/strict')
const { getHost } = require('./judgeKit')
const { judgeDesign } = require('../judge/core/judge')
const { buildResult } = require('../judge/core/verdict')
const d = require('./fixtures/ordersDesign')

// the reference design's service files, which most tests edit one line of
const S = d.SOURCES['order_service.py']
const N = d.SOURCES['notifier.py']

// Runs the reference design with one change: `files` replaces or (null) removes files, `canvas` edits the canvas, `judge` edits the judge file.
// Why the scale tests are off unless `scaled` is asked for: most of these tests change the canvas to prove one compile or wiring rule, and a design
// with an arrow missing would otherwise also fail on scale (covered by judgeScale.test.js), which is not what they are about
const run = async ({ files, canvas, judge, mode = 'submit', options, notes, scaled = false, phase, noHost = false } = {}) => {
  const host = noHost ? null : await getHost()
  const c = d.canvas()
  if (canvas) canvas(c)
  const j = d.judge()
  if (!scaled) j.scale = []
  if (judge) judge(j)
  const doc = d.files(files)
  if (notes) doc.notes = notes
  return judgeDesign(host, { judge: j, canvas: c, files: doc, mode, phase, lookup: d.lookup, options })
}
// removes arrows from the reference canvas
const without = (...pairs) => (c) => {
  c.edges = c.edges.filter((e) => !pairs.some(([from, to]) => e.from === from && e.to === to))
}
const withEdges = (...pairs) => (c) => {
  c.edges.push(...pairs.map(([from, to]) => ({ from, to })))
}
// the error codes of a result, to assert which rules fired and which did not
const codes = (r) => (r.errors || []).map((e) => e.code)
// the errors of one code, so a test reads the message or place of the rule it is about
const ofCode = (r, code) => (r.errors || []).filter((e) => e.code === code)

// ---- the reference design ----

// Intent: the reference must pass everything on Submit, so a rule that rejects it is a bug in the judge, not in the design (the baseline of every other test here).
test('the reference design is Accepted on Submit, with every hidden test passed, scale tests included', async () => {
  const r = await run({ scaled: true })
  assert.equal(r.verdict, 'Accepted')
  assert.equal(r.passed, 5)
  assert.equal(r.total, 5)
  assert.equal(r.hiddenPassed, true)
  assert.deepEqual(r.hints, [])
})

// Intent: Run is Submit without the hidden tests (JUDGE.md 5), so a reader sees the same verdict from the same code and never learns that hidden tests exist or passed.
test('Run judges the visible tests only: the same verdict for the same design, no hidden test, hiddenPassed false', async () => {
  const r = await run({ mode: 'run', scaled: true })
  assert.equal(r.verdict, 'Accepted')
  assert.equal(r.total, 5)
  assert.equal(r.hiddenPassed, false)
  assert.ok(r.results.every((x) => !x.hidden), 'no hidden test ran')
})

// Intent: the browser only has the public judge (titles of hidden tests, no steps), so Run must work from it, and Submit must refuse it because it cannot run hidden tests.
test('Run works from the public judge, which carries only the titles of the hidden tests, and Submit refuses it', async () => {
  const host = await getHost()
  const { publicJudge } = require('../models/Judge')
  const pub = publicJudge(d.judge())
  const r = await judgeDesign(host, { judge: pub, canvas: d.canvas(), files: d.files(), mode: 'run', lookup: d.lookup })
  assert.equal(r.verdict, 'Accepted')
  assert.equal(r.total, 5)
  await assert.rejects(() => judgeDesign(host, { judge: pub, canvas: d.canvas(), files: d.files(), mode: 'submit', lookup: d.lookup }), /full judge file/)
})

// Intent: JUDGE.md 5.1: a file no part uses is a hint, not an error, so a leftover draft never blocks a verdict.
test('an unused file is a hint, not an error', async () => {
  const r = await run({ files: { 'old_idea.py': 'x = 1\n' } })
  assert.equal(r.verdict, 'Accepted')
  assert.deepEqual(r.hints.map((h) => [h.code, h.file]), [['unused_file', 'old_idea.py']])
})

// Intent: JUDGE.md 5.1 says an unused file is a hint, so a leftover draft that does not parse, or a file with a reserved name, must not be a Compile Error;
// the problem is told on that file's hint. The same problems in a file a part uses are still Compile Errors.
test('a problem in a file no part uses is a hint, not a Compile Error', async () => {
  const r = await run({ files: { 'old_idea.py': 'def broken(:\n', 'json.py': 'x = 1\n' } })
  assert.equal(r.verdict, 'Accepted', JSON.stringify(r.errors))
  assert.deepEqual(r.hints.map((h) => [h.code, h.file]), [['unused_file', 'json.py'], ['unused_file', 'old_idea.py']])
  assert.match(r.hints[0].message, /json\.py is not used by any part, and it has a problem \(.*reserved/)
  assert.match(r.hints[1].message, /old_idea\.py is not used by any part, and it has a problem/)
  assert.equal(r.hints[1].line, 1)
  // the same broken text in a file a part does use still stops the run
  const used = await run({ files: { 'order_service.py': 'def broken(:\n' } })
  assert.equal(used.verdict, 'Compile Error')
})

// ---- 5.1 compile ----

// Intent: JUDGE.md 5.1: the reader must be told where the code fails to parse (file, line, column and Python's own message) before any test runs.
test('a syntax error is a Compile Error with the file, line, column and Python message', async () => {
  const r = await run({ files: { 'order_service.py': S + '\ndef broken(:\n    pass\n' } })
  assert.equal(r.verdict, 'Compile Error')
  const e = r.errors.find((x) => x.file === 'order_service.py')
  assert.ok(e.line > 30 && e.col >= 1 && e.message, JSON.stringify(e))
})

// Intent: JUDGE.md 5.1: all files are checked, so one run lists every problem and the reader does not fix them one submission at a time.
test('a restricted-Python rule is a Compile Error naming the file and line, and the other files are still checked', async () => {
  const r = await run({ files: { 'order_service.py': S + '\ndef peek(x):\n    return x.__class__\n', 'orders_db.py': 'x = (\n' } })
  assert.equal(r.verdict, 'Compile Error')
  const files = r.errors.map((e) => e.file)
  assert.ok(files.includes('order_service.py') && files.includes('orders_db.py'), 'every file with a problem is named')
  assert.match(r.errors.find((e) => e.file === 'order_service.py').message, /__class__/)
})

// Intent: JUDGE.md 3.2: a store needs a table with one key, or a call to it has nothing to find a row by; the error says which rule failed.
test('a schema file must declare a table, each with exactly one key()', async () => {
  let r = await run({ files: { 'orders_db.py': 'from katta import Table, key\nx = 1\n' } })
  assert.equal(r.verdict, 'Compile Error')
  assert.match(ofCode(r, 'schema_shape')[0].message, /declares no table/)
  r = await run({ files: { 'orders_db.py': 'from katta import Table, key\nclass A(Table):\n    id: str = key()\nclass B(Table):\n    id: str\n    other: str\n' } })
  assert.deepEqual(ofCode(r, 'schema_shape').map((e) => [e.line, e.message]), [[4, 'table B needs exactly one key() field, it has 0']])
  r = await run({ files: { 'orders_db.py': 'from katta import Table, key\nclass A(Table):\n    id: str = key()\n    other: str = key()\n' } })
  assert.match(ofCode(r, 'schema_shape')[0].message, /table A needs exactly one key\(\) field, it has 2/)
})

// Intent: JUDGE.md 3.2: a table may inherit its key, and SDK names may be imported under another name; both must be read from the ast the way Python reads them.
test('a table that extends another table of the file counts the key it inherits, and an alias of the SDK is still the SDK', async () => {
  const src = 'import katta as k\nfrom katta import key as primary\nclass Base(k.Table):\n    id: str = primary()\nclass Orders(Base):\n    customer_id: str = k.index()\n    idempotency_key: str = k.unique()\n    restaurant_id: str\n    status: str\n    total: float\n'
  assert.equal((await run({ files: { 'orders_db.py': src } })).verdict, 'Accepted')
})

// Intent: JUDGE.md 3.3: the engine builds a cache, topic or schedule from the one declaration in the file, so none or two is ambiguous and the error points at the extra line.
test('a cache file needs exactly one Cache(...), a topic file one Topic(...), a schedule file one Every(...)', async () => {
  let r = await run({ files: { 'menu_cache.py': 'from katta import Cache\n' } })
  assert.match(ofCode(r, 'cache_shape')[0].message, /exactly one Cache\(\.\.\.\) line \(it has 0\)/)
  r = await run({ files: { 'menu_cache.py': 'from katta import Cache\na = Cache(ttl_seconds=1)\nb = Cache(ttl_seconds=2)\n' } })
  assert.equal(ofCode(r, 'cache_shape')[0].line, 3, 'the error is on the extra line')
  r = await run({ files: { 'order_events.py': 'from katta import Topic\nt = Topic()\nu = Topic()\n' } })
  assert.match(ofCode(r, 'topic_shape')[0].message, /exactly one Topic\(\.\.\.\) line \(it has 2\)/)
  r = await run({ files: { 'expire_unpaid.py': 'from katta import Every\n' } })
  assert.match(ofCode(r, 'schedule_shape')[0].message, /exactly one Every\(\.\.\.\) line \(it has 0\)/)
})

// Intent: a Cache(...) inside a function is made only when that function runs, so it declares nothing about the file.
test('a Cache(...) inside a function is not a declaration of the file', async () => {
  const r = await run({ files: { 'menu_cache.py': 'from katta import Cache\ndef make():\n    return Cache(ttl_seconds=1)\n' } })
  assert.match(ofCode(r, 'cache_shape')[0].message, /it has 0/)
})

// Intent: JUDGE.md 3.3: a schedule that runs nothing is a silent mistake, so it must name a service file and a function in it, and the error says which is missing.
test('a schedule must name a service that exists and a function that service defines', async () => {
  let r = await run({ files: { 'expire_unpaid.py': 'from katta import Every\ns = Every(minutes=5, call=("nobody", "expire_unpaid_orders"))\n' } })
  assert.match(ofCode(r, 'schedule_service')[0].message, /no service file called nobody/)
  r = await run({ files: { 'expire_unpaid.py': 'from katta import Every\ns = Every(minutes=5, call=("notifier", "missing_fn"))\n' } })
  assert.match(ofCode(r, 'schedule_function')[0].message, /notifier.py has no function missing_fn/)
  assert.equal(r.verdict, 'Compile Error', 'a function that does not exist is a Compile Error, not a Wiring Error')
})

// Intent: JUDGE.md 5.1: the problem's functions are the contract the tests call, so each must exist once, with the same parameter names, or a call by name would reach the wrong code.
test('the contract: every function is defined exactly once, with the same parameter names in the same order', async () => {
  let r = await run({ files: { 'order_service.py': S.replace('def get_order(order_id):', 'def get_order_renamed(order_id):') } })
  assert.match(ofCode(r, 'contract_missing')[0].message, /^get_order is not defined in any service file/)
  r = await run({ files: { 'notifier.py': N + '\ndef get_order(order_id):\n    return None\n' } })
  assert.deepEqual(ofCode(r, 'contract_duplicate').map((e) => e.file).sort(), ['notifier.py', 'order_service.py'])
  r = await run({ files: { 'order_service.py': S.replace('def place_order(customer_id, restaurant_id, items, idempotency_key)', 'def place_order(restaurant_id, customer_id, items, idempotency_key)') } })
  assert.match(ofCode(r, 'contract_signature')[0].message, /place_order must take \(customer_id, restaurant_id, items, idempotency_key\) in this order, it takes \(restaurant_id, customer_id/)
  r = await run({ files: { 'order_service.py': S.replace('def get_order(order_id):', 'def get_order(order_id, extra=1):') } })
  assert.equal(ofCode(r, 'contract_signature').length, 1, 'an extra parameter is a different signature')
  r = await run({ files: { 'order_service.py': S.replace('def get_order(order_id):', 'def get_order(*order_id):') } })
  assert.equal(ofCode(r, 'contract_signature').length, 1, '*args is not a parameter the problem names')
})

// Intent: JUDGE.md 5.1: the reader may or may not write type hints; the judge checks parameter names and the shape of what is returned, never the hints.
test('type hints are optional and are not compared with the contract', async () => {
  const r = await run({ files: { 'order_service.py': S.replace('def get_order(order_id):', 'def get_order(order_id: int) -> list:') } })
  assert.equal(r.verdict, 'Accepted')
})

// Intent: a file that does not parse may hold the function, so reporting it as missing as well would send the reader to the wrong fix; the syntax error comes first.
test('a missing contract function is not also reported when a service file does not compile (it may be in that file)', async () => {
  const r = await run({ files: { 'notifier.py': 'def broken(:\n' } })
  assert.equal(r.verdict, 'Compile Error')
  assert.deepEqual(codes(r).filter((c) => c.startsWith('contract')), [])
})

// Intent: JUDGE.md 5.1: a file called json.py would shadow the standard module for the harness and the other files, so the name is refused for a file a part uses.
test('a file named like the harness or a standard-library module is a Compile Error', async () => {
  // Why a part is moved onto json.py: the name is only an error for a file a part uses; an unused json.py is a hint (see the unused-file test)
  const r = await run({ canvas: (c) => { c.nodes.find((n) => n.id === 'mc').file = 'json.py' }, files: { 'json.py': d.SOURCES['menu_cache.py'], 'menu_cache.py': null } })
  assert.equal(r.verdict, 'Compile Error')
  assert.match(r.errors[0].message, /reserved/)
})

// Intent: JUDGE.md 3: only Python is judged, so another language is refused with a Compile Error before anything is parsed.
test('a file that is not Python is a Compile Error', async () => {
  const host = await getHost()
  const files = d.files()
  files.language = 'cpp'
  const r = await judgeDesign(host, { judge: d.judge(), canvas: d.canvas(), files, mode: 'submit', lookup: d.lookup })
  assert.equal(r.verdict, 'Compile Error')
  assert.equal(r.errors[0].code, 'language')
})

// ---- 5.1 parts and files ----

// Intent: JUDGE.md 5.1: a part with no code cannot serve the design; the error names the part the way the page labels it, so the reader can find it.
test('a part that needs a file and has none is a Compile Error naming the part', async () => {
  const r = await run({ canvas: (c) => c.nodes.push(d.node('extra', 'sql-database', { label: 'Archive' })) })
  assert.equal(r.verdict, 'Compile Error')
  assert.deepEqual(ofCode(r, 'missing_file').map((e) => [e.part, e.message]), [['extra', 'Archive has no file yet (open its Code tab)']])
})

// Intent: JUDGE.md 5.1: the canvas points at a file that was deleted or renamed; the error says which file, instead of a later failure about a missing function.
test('a part that names a file that is not among the files is a Compile Error', async () => {
  const r = await run({ files: { 'menu_cache.py': null } })
  assert.match(ofCode(r, 'missing_file')[0].message, /uses menu_cache.py, which is not one of your files/)
})

// Intent: JUDGE.md 5.7. `phase` says which button the reader pressed, so the judge no longer guesses from the files.
// A part left described-not-coded, as the tests above make one
const describedMc = (c) => { c.nodes.find((n) => n.id === 'mc').file = undefined; c.nodes.find((n) => n.id === 'mc').label = 'Menu cache' }

// Intent: JUDGE.md 5.7: the button decides the judge, so a design with complete code is still judged as a design, and the result says nothing about writing code.
test("phase 'hld' judges the design even when every part has complete code, and says nothing about writing code", async () => {
  for (const mode of ['submit', 'run']) {
    const r = await run({ phase: 'hld', mode })
    assert.equal(r.phase, 'hld')
    assert.equal(r.hld, true)
    assert.ok(['Design Accepted', 'Design Error', "Doesn't Scale", 'Not Fault Tolerant'].includes(r.verdict), r.verdict)
    assert.deepEqual(r.results, [], 'the code is not run')
    assert.deepEqual(r.toCode, [], 'no part is "still to code"')
    assert.doesNotMatch([r.message, ...r.hints.map((h) => h.message)].join(' '), /code/i)
  }
})

// Intent: the HLD judge needs no Python, so the browser can skip loading Pyodide for it; a host of null must work.
test("phase 'hld' needs no host: the browser can skip loading Python", async () => {
  const r = await run({ phase: 'hld', noHost: true, files: { 'order_service.py': null } })
  assert.equal(r.phase, 'hld')
  assert.equal(r.hld, true)
})

// Intent: pressing the code judge's button on a design with no code must say the code is missing, and never hand out a design verdict for it.
test("phase 'lld' on a design that is not coded is a Compile Error, never a design verdict", async () => {
  for (const mode of ['submit', 'run']) {
    const r = await run({ phase: 'lld', mode, canvas: describedMc, files: { 'menu_cache.py': null } })
    assert.equal(r.phase, 'lld')
    assert.equal(r.verdict, 'Compile Error', mode)
    assert.notEqual(r.hld, true)
    assert.ok(codes(r).some((c) => c === 'described_not_coded' || c === 'missing_file'), codes(r).join())
  }
})

// Intent: an explicit lld phase on coded files must change nothing from the plain code judge.
test("phase 'lld' on a coded design is the code judge, as before", async () => {
  const r = await run({ phase: 'lld' })
  assert.equal(r.phase, 'lld')
  assert.equal(r.verdict, 'Accepted')
})

// Intent: a caller that sends no phase still gets a verdict (judged from the files), and the result says which phase it was so the page can show it.
test('no phase keeps the old guess from the files, and the result says which phase was judged', async () => {
  const coded = await run()
  assert.equal(coded.phase, 'lld')
  assert.equal(coded.verdict, 'Accepted')
  // the same setup as the described-not-coded test below: two parts still at their template and a note on a third
  const described = await run({ canvas: describedMc, files: { 'menu_cache.py': null, 'notifier.py': d.judge().templates.service }, notes: { mc: 'caches the menu' } })
  assert.equal(described.phase, 'hld')
  assert.equal(described.hld, true)
})

// Intent: a phase that is not one of the two is a bug in the page, not something a reader typed, so it throws like a wrong `mode` does.
test('any other phase throws, as mode does', async () => {
  for (const phase of ['HLD', 'code', null, 1]) await assert.rejects(run({ phase }), /phase must be "hld" or "lld"/)
})

// Intent: JUDGE.md 5.7. A design with a part described but not coded gets no code stage at all (coded parts are never judged on their own); the HLD judge
// judges its canvas instead, in Run and Submit alike, and names every part whose code is still to write. It never says Accepted, which means working code.
test('described, not coded: Run and Submit both judge the canvas alone (HLD) and name every part still to code', async () => {
  const canvas = (c) => {
    c.nodes.find((n) => n.id === 'mc').file = undefined
    c.nodes.find((n) => n.id === 'notif').label = 'Notifier'
    c.nodes.find((n) => n.id === 'notif2').label = 'Second notifier'
    c.nodes.find((n) => n.id === 'mc').label = 'Menu cache'
  }
  const opts = { files: { 'menu_cache.py': null, 'notifier.py': d.judge().templates.service }, canvas, notes: { mc: 'caches the menu', q: 'a note on a part that is coded changes nothing' } }
  for (const mode of ['submit', 'run']) {
    const r = await run({ ...opts, mode })
    assert.equal(r.hld, true, mode)
    assert.notEqual(r.verdict, 'Accepted')
    assert.ok(['Design Accepted', 'Design Error', "Doesn't Scale", 'Not Fault Tolerant'].includes(r.verdict), r.verdict)
    assert.deepEqual(r.toCode.map((x) => x.name), ['Menu cache', 'Notifier', 'Second notifier'])
    assert.deepEqual(r.results, [], 'coded parts are not judged on their own')
  }
})

// Intent: JUDGE.md 5.7: a cache, topic or schedule has nothing to write, so its template counts as coded; a service equal to its template is the one that is not coded.
test('a cache, topic or schedule file left as its template counts as coded; only a service still equal to its template does not', async () => {
  const j = d.judge()
  const r = await run({ files: { 'menu_cache.py': j.templates.cache, 'order_events.py': j.templates.topic, 'expire_unpaid.py': 'from katta import Every\nschedule = Every(minutes=5, call=("notifier", "expire_unpaid_orders"))\n' } })
  assert.equal(r.verdict, 'Accepted')
  const s = await run({ files: { 'order_service.py': j.templates.service } })
  assert.equal(s.hld, true, 'a service left as its template is not coded, so the design is judged on its canvas (JUDGE.md 5.7)')
  assert.ok(s.toCode.length >= 1)
})

// Intent: JUDGE.md 3.1: only compute parts may share a file (two servers running one service file); two stores or a store and a topic on one file would be two machines with one name.
test('parts of one kind may share a file only when they are compute parts', async () => {
  const dup = await run({ canvas: (c) => { c.nodes.find((n) => n.id === 'q').file = 'orders_db.py' } })
  assert.equal(dup.verdict, 'Compile Error')
  assert.equal(ofCode(dup, 'shared_file').length, 1, 'a store and a topic on one file')
  const twoStores = await run({ canvas: (c) => c.nodes.push(d.node('db2', 'sql-database', { file: 'orders_db.py' })) })
  assert.match(ofCode(twoStores, 'shared_file')[0].message, /only compute parts can share a file/)
  assert.deepEqual(ofCode(twoStores, 'shared_file')[0].parts, ['db', 'db2'])
  // the reference design already shares order_service.py between api1 and api2
  assert.equal((await run()).verdict, 'Accepted')
})

// Intent: JUDGE.md 5.1: the SDK reaches an outside service by name, so a file with the same name would make `call("payments")` mean two things.
test('a file named like an outside service is a Compile Error: one name would mean two things', async () => {
  const r = await run({ canvas: (c) => { c.nodes.find((n) => n.id === 'notif').file = 'payments.py' }, files: { 'payments.py': N, 'notifier.py': null }, })
  assert.ok(ofCode(r, 'name_taken').length >= 1)
})

// ---- 5.2 wiring, static ----

// Intent: JUDGE.md 5.2: a call must follow an arrow the reader drew; the error names the file, line, call and the two parts so the reader can draw it.
test('a call with no arrow is a Wiring Error naming the file, line, call, missing arrow and the two parts', async () => {
  const r = await run({ canvas: without(['api1', 'db'], ['api2', 'db']) })
  assert.equal(r.verdict, 'Wiring Error')
  const e = r.errors.find((x) => x.call === 'db("orders_db")')
  assert.equal(e.code, 'wiring_arrow')
  assert.equal(e.file, 'order_service.py')
  assert.ok(e.line > 0 && e.col > 0)
  assert.equal(e.arrow, 'order_service.py -> orders_db.py')
  assert.deepEqual(e.parts, ['api1', 'db'])
  assert.equal(r.results.length, 0, 'no test ran')
})

// Intent: JUDGE.md 5.2: two servers run one service file, and a call from the file needs an arrow from only one of them.
test('one arrow from any part running the file is enough: two servers share a service file', async () => {
  const r = await run({ canvas: without(['api2', 'db']) })
  assert.equal(r.verdict, 'Accepted')
})

// Intent: JUDGE.md 5.2: a proxy (gateway, load balancer) is not a machine that runs code, so a path through proxies is a direct call.
test('an arrow through proxies only counts: client, load balancer, server', async () => {
  // order_service reaches the database through a gateway and a load balancer, both proxies
  const r = await run({
    canvas: (c) => {
      without(['api1', 'db'], ['api2', 'db'])(c)
      c.nodes.push(d.node('gw', 'api-gateway'), d.node('lb2', 'load-balancer'))
      withEdges(['api1', 'gw'], ['api2', 'gw'], ['gw', 'lb2'], ['lb2', 'db'])(c)
    }
  })
  assert.equal(r.verdict, 'Accepted')
})

// Intent: JUDGE.md 5.2: a queue hands a message to a handler, it does not carry a call, so server, queue, server is not a call path.
test('an arrow through a queue does not count as a path: server, queue, server is not a call', async () => {
  const code = S.replace('    seen = orders', '    call("notifier", "expire_unpaid_orders")\n    seen = orders').replace('from katta import db,', 'from katta import call, db,')
  const r = await run({ files: { 'order_service.py': code } })
  assert.equal(r.verdict, 'Wiring Error')
  const e = r.errors.find((x) => x.call === 'call("notifier", "expire_unpaid_orders")')
  assert.ok(e, JSON.stringify(r.errors))
  assert.match(e.message, /a queue does not count/)
  // the same call with a direct arrow is fine
  const ok = await run({ files: { 'order_service.py': code }, canvas: withEdges(['api1', 'notif']) })
  assert.equal(ok.verdict, 'Accepted')
})

// Intent: JUDGE.md 5.2: db(), cache() and publish() each need a file of their own kind; the error says what the name is and what the call needs.
test('a name that is not a file of the right kind is a Wiring Error: a cache used as a store, a store as a topic, a missing file, an unused file', async () => {
  const swap = (from, to) => S.replace(from, to)
  const cases = [
    [swap('db("orders_db")', 'db("menu_cache")'), /menu_cache.py is on a cache part, but db\(\) needs a store/],
    [swap('publish("order_events"', 'publish("orders_db"'), /orders_db.py is on a store part, but publish\(\) needs a topic/],
    [swap('cache("menu_cache")', 'cache("nowhere")'), /there is no file called nowhere.py/],
    [swap('external("payments")', 'external("nowhere")'), /this problem has no outside service called nowhere \(it has payments, push\)/],
  ]
  for (const [code, message] of cases) {
    const r = await run({ files: { 'order_service.py': code } })
    assert.equal(r.verdict, 'Wiring Error', message.source)
    assert.match(ofCode(r, 'wiring_name')[0].message, message)
  }
  const unused = await run({ files: { 'order_service.py': swap('cache("menu_cache")', 'cache("spare")'), 'spare.py': 'from katta import Cache\nc = Cache()\n' } })
  assert.match(ofCode(unused, 'wiring_name')[0].message, /spare.py is not attached to any part of the canvas/)
})

// Intent: JUDGE.md 5.2: a handler is reached from its topic and a scheduled function from its scheduler, so those two arrows are the ones checked for @on and Every.
test('@on needs an arrow from the topic to the service, and a schedule one from its scheduler', async () => {
  let r = await run({ canvas: without(['q', 'notif'], ['q', 'notif2']) })
  assert.equal(r.verdict, 'Wiring Error')
  assert.equal(ofCode(r, 'wiring_arrow')[0].call, '@on("order_events")')
  assert.equal(ofCode(r, 'wiring_arrow')[0].arrow, 'order_events.py -> notifier.py')
  r = await run({ canvas: without(['sch', 'notif'], ['sch', 'notif2']) })
  assert.equal(ofCode(r, 'wiring_arrow')[0].file, 'expire_unpaid.py')
  assert.equal(ofCode(r, 'wiring_arrow')[0].call, 'Every(call=("notifier", "expire_unpaid_orders"))')
})

// Intent: JUDGE.md 5.2: a client can only call the functions it has a path to, so a design where the client cannot reach a function fails before any test runs.
test('a contract function must be reachable from its client through the canvas', async () => {
  let r = await run({ canvas: without(['app', 'lb']) })
  assert.equal(r.verdict, 'Wiring Error')
  assert.deepEqual(ofCode(r, 'wiring_reach').map((e) => e.message.split(' ')[0]).sort(), ['get_menu', 'get_order', 'place_order'])
  assert.deepEqual(ofCode(r, 'wiring_reach')[0].parts, ['app', 'api1'])
  // no client part says it is the problem's client
  r = await run({ canvas: (c) => { c.nodes.find((n) => n.id === 'app').app = undefined } })
  assert.equal(ofCode(r, 'wiring_client').length, 3)
  assert.match(ofCode(r, 'wiring_client')[0].message, /no client part is marked as it/)
  // a client part that is not one of the problem's clients
  r = await run({ canvas: (c) => { c.nodes.find((n) => n.id === 'app').app = 'courier_app' } })
  assert.equal(ofCode(r, 'wiring_app')[0].part, 'app')
})

// Intent: JUDGE.md 5.2: a CDN is a hop on the way to the server, like a proxy, so it must not block the path from the client.
test('a client reaches its functions through a CDN as well as through proxies', async () => {
  const r = await run({ canvas: (c) => { without(['app', 'lb'])(c); c.nodes.push(d.node('cdn', 'cdn')); withEdges(['app', 'cdn'], ['cdn', 'lb'])(c) } })
  assert.equal(r.verdict, 'Accepted')
})

// Intent: JUDGE.md 5.2: a name built at run time cannot be checked statically, so it is left to the engine and not reported as a static error.
test('a call whose name is built from data is not a static error: only the engine can know it', async () => {
  const code = S.replaceAll('db("orders_db")', 'db("orders_" + "db")')
  const r = await run({ files: { 'order_service.py': code }, canvas: without(['api1', 'db'], ['api2', 'db']) })
  // not caught statically, so the tests run, and the first one that touches the store breaks at run time
  assert.equal(r.verdict, 'Wiring Error')
  assert.equal(r.stage, 'wiring')
  assert.equal(r.results[0].verdict, 'Wiring Error')
})

// ---- 5.2 wiring, at run time ----

// Intent: JUDGE.md 5.2: the engine checks every call as it happens, and a reader's `except` must not hide the break, so the verdict is still Wiring Error with the place.
test('a runtime wiring break in a visible test is a Wiring Error naming the file, line, call and arrow, even when the code catches it', async () => {
  // the name is built from data, so only the engine can see it; place_order catches the WiringError and carries on without a store
  const caught = S.replace('    orders = db("orders_db").Orders\n    seen = orders.find_one(idempotency_key=idempotency_key)', '    try:\n        orders = db("orders_" + "db").Orders\n        seen = orders.find_one(idempotency_key=idempotency_key)\n    except Exception:\n        orders = None\n        seen = None').replace('    orders.insert(order)\n', '').replace('db("orders_db").Orders.get(order_id)', 'None')
  assert.notEqual(caught, S)
  const r = await run({ files: { 'order_service.py': caught }, canvas: without(['api1', 'db'], ['api2', 'db']) })
  assert.equal(r.verdict, 'Wiring Error')
  const e = r.errors[0]
  assert.equal(e.code, 'wiring_runtime')
  assert.equal(e.file, 'order_service.py')
  assert.equal(e.call, 'db("orders_db")')
  assert.equal(e.arrow, 'order_service.py -> orders_db.py')
  assert.deepEqual(e.parts, ['api1', 'db'])
  assert.equal(e.line, null, 'the line is only known when the error was not caught')
})

// Intent: a wiring break that nothing catches must still name the line of the call, and not only say that the test failed.
test('an uncaught runtime wiring break names the line', async () => {
  const code = S.replaceAll('db("orders_db")', 'db("orders_" + "db")')
  const r = await run({ files: { 'order_service.py': code }, canvas: without(['api1', 'db'], ['api2', 'db']) })
  assert.equal(r.verdict, 'Wiring Error')
  const e = r.errors[0]
  assert.equal(e.line, code.split('\n').findIndex((l) => l.includes('"orders_" + "db"')) + 1)
})

// Intent: JUDGE.md 7.2: a hidden test shows only its title, so a wiring break found there gives the combined hidden outcome, with no file or line that would reveal the input.
test('a wiring break that only a hidden test reaches gives the combined hidden outcome, with no file or line', async () => {
  // order_service reaches the notifier only through the queue, which is not a path, and the name is built from data, so nothing static can see it
  const code = S.replace('    seen = orders', '    if customer_id == "c9":\n        call("noti" + "fier", "expire_unpaid_orders")\n    seen = orders').replace('from katta import db,', 'from katta import call, db,')
  const r = await run({ files: { 'order_service.py': code } })
  assert.equal(r.verdict, 'Wrong Answer')
  assert.deepEqual(r.failed, { id: 'survives-restart', title: 'An order survives a restart of the services', hidden: true, group: 'problem' })
  assert.equal(r.message, null)
  assert.equal(r.errors, undefined, 'no file, line or call is named')
})

// ---- 5.3 correctness ----

// Intent: JUDGE.md 5.3: a visible test is the place to show everything, so the reader sees the step, the input, the expected value and what came back.
test('a wrong value in a visible test is Wrong Answer with the step, the input, what was expected and what came back', async () => {
  const r = await run({ files: { 'order_service.py': S.replace('"total": float(total)', '"total": float(total) + 1') } })
  assert.equal(r.verdict, 'Wrong Answer')
  assert.equal(r.failed.id, 'pay-and-store')
  const t = r.results[0]
  assert.equal(t.status, 'failed')
  assert.equal(t.failure.step, 2)
  assert.deepEqual(t.failure.input, { call: 'place_order', args: ['c1', 'r1', [{ item_id: 'b', price: 12.5, qty: 2 }], 'k1'] })
  assert.equal(t.failure.at, 'total')
  assert.equal(t.failure.got.total, 26)
  assert.equal(t.failure.expected.total, 25)
  assert.match(t.message, /total: expected 25, got 26/)
})

// Intent: JUDGE.md 5.3: a function must return what its declared type says (required fields and their kinds); extra fields are fine, so a design may return more than the contract asks.
test('a contract function that returns the wrong shape is Wrong Answer: required fields and kinds are checked, extra fields are fine', async () => {
  // extra fields are fine: the reference place_order already returns restaurant_id and idempotency_key
  assert.equal((await run()).verdict, 'Accepted')
  let r = await run({ files: { 'order_service.py': S.replace('    return order\n', '    return {k: v for k, v in order.items() if k != "status"}\n') } })
  assert.equal(r.verdict, 'Wrong Answer')
  assert.match(r.results[0].message, /place_order must return Order: Order is missing the field status/)
  r = await run({ files: { 'order_service.py': S.replace('    return order\n', '    return {**order, "total": "lots"}\n') } })
  assert.match(r.results[0].message, /total: expected number, got a string/)
  r = await run({ files: { 'order_service.py': S.replace('menu = {"restaurant_id": restaurant_id, "items": items}', 'menu = {"restaurant_id": restaurant_id, "items": [{"item_id": "b"}]}') } })
  assert.match(r.results.find((x) => x.id === 'menu').message, /items\[0\]\.name|items\[0\]: Order|MenuItem is missing the field name/)
})

// Intent: JUDGE.md 5.3: an error the test does not expect is a wrong answer, and so is a failure the test never looked at, so a design cannot hide a failure by raising it.
test('a call that raises a UserError the test did not expect is Wrong Answer, and so is a call whose error is never looked at', async () => {
  // the test expects a result: the error is not one
  const code = { 'order_service.py': S.replace('    seen = orders', '    raise UserError("closed")\n    seen = orders') }
  let r = await run({ files: code })
  assert.equal(r.verdict, 'Wrong Answer')
  assert.match(r.results[0].message, /place_order raised UserError\("closed"\) instead of returning a result/)
  // the test goes on without looking at the error
  r = await run({ files: code, judge: (j) => { j.correctness[0].steps.splice(1, 1) } })
  assert.equal(r.verdict, 'Wrong Answer')
  assert.match(r.results[0].message, /raised UserError\("closed"\) and the test did not expect it/)
  // and the error at the very end of a test counts the same
  r = await run({ files: code, judge: (j) => { j.correctness[0].steps = [j.correctness[0].steps[0]] } })
  assert.match(r.results[0].message, /did not expect it/)
})

// Intent: a call that failed with a UserError must not satisfy a loose expectation ("$dict", "$any", {} or a partial match), because the
// {error, message} stand-in is itself a dict and a reader who raises on every input would otherwise pass; only {error: ...} accepts it
test('a failed call does not pass a result expectation that only a dict, anything or an empty match would accept', async () => {
  const code = { 'order_service.py': S.replace('    seen = orders', '    raise UserError("closed")\n    seen = orders') }
  for (const expected of ['$dict', '$any', {}, { message: '$str' }]) {
    const r = await run({ files: code, judge: (j) => { j.correctness[0].steps[1] = { expect: expected } } })
    assert.equal(r.verdict, 'Wrong Answer', `expect ${JSON.stringify(expected)}`)
    assert.match(r.results[0].message, /place_order raised UserError\("closed"\) instead of returning a result/)
  }
  // the test that asks for the error still gets it
  const ok = await run({ files: code, judge: (j) => { j.correctness[0].steps = [j.correctness[0].steps[0], { expect: { error: 'closed' } }] } })
  assert.notEqual(ok.results[0].message && /instead of returning/.test(ok.results[0].message), true)
})

// Intent: JUDGE.md 7.1: the traceback holds the reader's own frames only, so it shows where their code failed without exposing the harness.
test('an uncaught exception is a Runtime Error with the traceback of the reader\'s own frames only', async () => {
  const r = await run({ files: { 'order_service.py': S.replace('def get_order(order_id):', 'def helper(x):\n    return 1 / x\n\n\ndef get_order(order_id):\n    helper(0)') } })
  assert.equal(r.verdict, 'Runtime Error')
  const t = r.results[0]
  assert.equal(t.failure.error.type, 'ZeroDivisionError')
  assert.deepEqual(t.failure.error.traceback.map((f) => [f.file, f.name]), [['order_service.py', 'get_order'], ['order_service.py', 'helper']])
  assert.match(r.message, /ZeroDivisionError: division by zero \(order_service.py line \d+\)/)
})

// Intent: JUDGE.md 5.3: a file runs its top level when it loads, so an error there is a Runtime Error that names the file, not a failure of the first test.
test('a file that fails while it loads is a Runtime Error naming the file', async () => {
  const r = await run({ files: { 'order_service.py': 'raise ValueError("no")\n' + S } })
  assert.equal(r.verdict, 'Runtime Error')
  assert.match(r.message, /order_service.py failed while loading: ValueError: no/)
})

// Intent: JUDGE.md 7.2: the log of a visible test helps the reader debug; a hidden test's log could carry its inputs, so it is never shown.
test('a visible test shows its log; a hidden test never does', async () => {
  const code = S.replace('    seen = orders', '    log("hello", customer_id)\n    seen = orders').replace('from katta import db,', 'from katta import log, db,')
  const r = await run({ files: { 'order_service.py': code } })
  assert.equal(r.verdict, 'Accepted')
  assert.match(r.results[0].log, /hello c1/)
  const hidden = await run({ files: { 'order_service.py': code.replace('"total": float(total)', '"total": float(total) if customer_id != "c9" else 0') } })
  assert.equal(hidden.verdict, 'Wrong Answer')
  assert.ok(!JSON.stringify(hidden).includes('hello c9'), 'the log of a hidden test never leaves')
})

// Intent: JUDGE.md 5.3: a run is cut by lines counted, not by time, so the same code gives the same verdict on any machine; the test that ran over is named.
test('a scenario over its line budget is Time Limit Exceeded naming the test', async () => {
  const r = await run({ files: { 'order_service.py': S.replace('def get_order(order_id):', 'def get_order(order_id):\n    while True:\n        pass') }, options: { linesPerScenario: 5000 } })
  assert.equal(r.verdict, 'Time Limit Exceeded')
  assert.equal(r.failed.id, 'pay-and-store')
  assert.match(r.message, /ran more than 5000 lines of your code in this test/)
})

// Intent: JUDGE.md 5.3: the whole submission has a budget too; going over it names no test, because it may be a hidden one that was running.
test('the line budget of the whole submission is Time Limit Exceeded naming no test, whichever scenario was running', async () => {
  // a budget that the first visible scenarios fit in and the later ones, hidden included, run over
  const r = await run({ options: { linesPerSubmission: 200, linesPerScenario: 200 } })
  assert.equal(r.verdict, 'Time Limit Exceeded')
  assert.equal(r.failed, undefined, 'no test is named')
  assert.match(r.message, /the tests together used more than the budget for a whole submission/)
})

// Intent: JUDGE.md 7.1: the visible tests run first, and once one fails the hidden ones are not run, so nothing of them can reach a design that is already known to fail.
test('visible tests run first and hidden ones are not run once a visible one has failed', async () => {
  const host = await getHost()
  const seen = []
  const spy = { attach: (e) => host.attach(e), call: (m, p) => { if (m === 'begin_scenario') seen.push(m); return host.call(m, p) } }
  const bad = d.files({ 'order_service.py': S.replace('"total": float(total)', '"total": 0.0') })
  const r = await judgeDesign(spy, { judge: d.judge(), canvas: d.canvas(), files: bad, mode: 'submit', lookup: d.lookup })
  assert.equal(r.verdict, 'Wrong Answer')
  assert.equal(seen.length, 5, 'the five visible scenarios ran, the two hidden ones did not')
  assert.equal(r.hiddenPassed, false)
  assert.equal(r.passed + r.results.filter((x) => x.status === 'failed').length, 5)
})

// ---- 7.2 what is shown for a hidden test ----

// the hidden test "survives-restart" places an order for c9: each design below breaks only for c9, in a different way
const hiddenBreaks = {
  'a wrong value': '',
  'an exception': 'if customer_id == "c9":\n    raise ValueError("secret input " + customer_id)',
  'a UserError': 'if customer_id == "c9":\n    raise UserError("secret_code_" + customer_id)',
  'a log and an exception': 'if customer_id == "c9":\n    log("secret log " + customer_id)\n    raise ValueError("x")',
  'an infinite loop': 'while customer_id == "c9":\n    pass',
  'running out of memory': 'if customer_id == "c9":\n    bytearray(2**31)',
  'a very deep recursion': 'if customer_id == "c9":\n    deep(1)',
}

// Intent: JUDGE.md 7.2: the reader's code chooses how it fails on a given input, so whatever the way (error, log, loop, memory, recursion) the outcome must be one and the same, or the way would leak the input.
test('a hidden test that fails in any way gives the same combined outcome: Wrong Answer, its title, and nothing else', async () => {
  const outcomes = []
  for (const [name, line] of Object.entries(hiddenBreaks)) {
    let code = S.replace('    seen = orders', `    ${line.split('\n').join('\n    ')}\n    seen = orders`)
    code = code.replace('from katta import db,', 'from katta import log, db,').replace('def get_menu', 'def deep(n):\n    return deep(n + 1)\n\n\ndef get_menu')
    // a "wrong value" is returned from the end of place_order, the others raise or loop before the lookup
    // a wrong value has to be what the hidden test reads back, so it is get_order that answers wrongly for c9
    if (name === 'a wrong value') code = S.replace('    return row\n', '    return {**row, "total": 1.0} if row.customer_id == "c9" else row\n')
    const r = await run({ files: { 'order_service.py': code }, options: { linesPerScenario: 3000 } })
    assert.equal(r.verdict, 'Wrong Answer', name)
    assert.deepEqual(r.failed, { id: 'survives-restart', title: 'An order survives a restart of the services', hidden: true, group: 'problem' }, name)
    const text = JSON.stringify(r)
    for (const leak of ['secret', 'c9', 'ValueError', 'order_service.py', 'ms']) assert.ok(!text.includes(`"${leak}"`) && !text.includes(leak === 'ms' ? '"ms"' : leak), `${name}: ${leak} leaked`)
    assert.equal(r.message, null, name)
    // the visible tests' own line counts differ because each variant is different source; everything about the hidden test and the verdict must not
    outcomes.push(JSON.stringify({ ...r, results: r.results.map(({ lines, ...rest }) => rest) }))
  }
  assert.equal(new Set(outcomes).size, 1, 'every way of failing gives byte-identical output apart from the visible tests\' own line counts')
})

// Intent: JUDGE.md 7.2: the stored result of a hidden test is its id and title and nothing else, and the counts of passed and total cover the visible ones only.
test('the hidden entry of the results carries the id and title only, and passed and total count visible tests only', async () => {
  const r = await run({ files: { 'order_service.py': S.replace('    seen = orders', '    if customer_id == "c9":\n        raise ValueError("x")\n    seen = orders') } })
  const hidden = r.results.filter((x) => x.hidden)
  assert.deepEqual(hidden, [{ id: 'survives-restart', title: 'An order survives a restart of the services', hidden: true, group: 'problem', status: 'failed', verdict: 'Wrong Answer' }])
  assert.equal(r.passed, 5)
  assert.equal(r.total, 5)
  assert.equal(r.hiddenPassed, false)
})

// Intent: JUDGE.md 7.2: with several hidden failures the named one is the first in the file's order, so the result does not depend on how the code failed.
test('the first hidden test that failed is the one named, whichever later ones fail too', async () => {
  const code = S.replace('    seen = orders', '    if customer_id in ("c9", "c7"):\n        raise ValueError("x")\n    seen = orders')
  const r = await run({ files: { 'order_service.py': code } })
  assert.equal(r.failed.id, 'survives-restart')
})

// the verdict builder on results a unit test can make up: a hidden scenario that ends in any status gives one outcome; a visible one its own
test('every way a hidden scenario can end gives the combined outcome, and every way a visible one can end gives its own verdict', () => {
  const visible = [{ id: 'v', title: 'Visible', steps: [{ call: 'f' }] }]
  const hidden = [{ id: 'h', title: 'Hidden title', hidden: true, steps: [] }]
  const layout = { byStem: new Map(), sinks: [] }
  const build = (vStatus, hStatus, extra = {}) =>
    buildResult({
      r: { stage: 'scenarios', scenarios: [{ id: 'v', status: vStatus, steps: [], error: { limit: 'scenario', message: 'm', type: 'T', traceback: [] }, lines: 9, ...extra }, { id: 'h', status: hStatus, steps: [], error: { message: 'secret', type: 'Secret', traceback: [{ file: 'a.py', line: 3 }] }, lines: 77, log: ['secret log'] }], stopped: null },
      mode: 'submit', visible, hidden, layout, hints: []
    })
  const expected = { verdict: 'Wrong Answer', stage: 'run', message: null, passed: 1, total: 1, hiddenPassed: false, failed: { id: 'h', title: 'Hidden title', hidden: true, group: 'problem' } }
  for (const status of ['wrong_answer', 'runtime_error', 'setup_error', 'tle', 'mle', 'timeout', 'protocol', 'crash', 'harness']) {
    const r = build('completed', status)
    assert.deepEqual({ ...r, results: undefined, hints: undefined }, { ...expected, results: undefined, hints: undefined }, status)
    assert.deepEqual(r.results.filter((x) => x.hidden), [{ id: 'h', title: 'Hidden title', hidden: true, group: 'problem', status: 'failed', verdict: 'Wrong Answer' }], status)
    assert.ok(!JSON.stringify(r).includes('secret'), status)
  }
  const verdicts = { wrong_answer: 'Wrong Answer', runtime_error: 'Runtime Error', setup_error: 'Runtime Error', tle: 'Time Limit Exceeded', mle: 'Memory Limit Exceeded', timeout: 'Judge Timeout' }
  for (const [status, verdict] of Object.entries(verdicts)) assert.equal(build(status, 'skipped').verdict, verdict, status)
  assert.equal(build('timeout', 'skipped').message, 'cut off by the time limit; long built-in work on big data is the usual cause')
})

// Intent: JUDGE.md 5.3 and 7.2: a cut-off by the whole budget names no test, and a hidden test that runs over its own budget gives the combined outcome, not Time Limit Exceeded with its title.
test('a scenario cut off by the whole-submission budget names no test, hidden or visible, and a per-scenario TLE of a hidden test is the combined outcome', () => {
  const visible = [{ id: 'v', title: 'Visible', steps: [] }]
  const hidden = [{ id: 'h', title: 'Hidden title', hidden: true, steps: [] }]
  const layout = { byStem: new Map(), sinks: [] }
  const r = (hRes, stopped) => buildResult({ r: { stage: 'scenarios', scenarios: [{ id: 'v', status: 'completed', steps: [] }, { id: 'h', steps: [], ...hRes }], stopped }, mode: 'submit', visible, hidden, layout, hints: [] })
  const sub = r({ status: 'tle', error: { limit: 'submission' } }, 'submission_lines')
  assert.equal(sub.verdict, 'Time Limit Exceeded')
  assert.equal(sub.failed, undefined)
  assert.ok(!JSON.stringify(sub).includes('Hidden title'))
  const per = r({ status: 'tle', error: { limit: 'scenario' } }, null)
  assert.equal(per.verdict, 'Wrong Answer')
  assert.equal(per.failed.title, 'Hidden title')
  // a visible scenario over the whole-submission budget is shown as cut off, not as failed
  const visOver = buildResult({ r: { stage: 'scenarios', scenarios: [{ id: 'v', status: 'tle', error: { limit: 'submission' }, steps: [] }, { id: 'h', status: 'skipped', steps: [] }], stopped: 'submission_lines' }, mode: 'submit', visible, hidden, layout, hints: [] })
  assert.equal(visOver.results[0].status, 'cut_off')
  assert.equal(visOver.verdict, 'Time Limit Exceeded')
})

// Intent: JUDGE.md 7.1: when a design has several kinds of failure the verdict is the first in the fixed order, so the same design always gets the same verdict.
test('the stages come in the order of JUDGE.md 7.1: a compile error outranks a wiring error, which outranks a wrong answer', async () => {
  const both = await run({ files: { 'orders_db.py': 'from katta import Table\n' }, canvas: without(['api1', 'db'], ['api2', 'db']) })
  assert.equal(both.verdict, 'Compile Error')
  const wiringAndWrong = await run({ files: { 'order_service.py': S.replace('"total": float(total)', '"total": 0.0') }, canvas: without(['q', 'notif'], ['q', 'notif2']) })
  assert.equal(wiringAndWrong.verdict, 'Wiring Error')
})

// ---- review fixes: facts read from module-level branches, declarations under a branch, the Submit message, the language error ----

// Intent: a def under a module-level if/try runs at load like a def at the top, so a contract function defined there is defined (it was a false "contract_missing")
test('a contract function defined inside a module-level if, try or with is found', async () => {
  const wrapped = S.replace(/def get_menu\(restaurant_id\):[\s\S]*?\n\n\n/, (m) => `if True:\n${m.trimEnd().split('\n').map((l) => (l ? `    ${l}` : l)).join('\n')}\n\n\n`)
  assert.notEqual(wrapped, S, 'the test source changed')
  const r = await run({ files: { 'order_service.py': wrapped } })
  assert.equal(r.verdict, 'Accepted', JSON.stringify(r.errors))
  const t = S.replace('def get_menu(restaurant_id):', 'try:\n    pass\nexcept ImportError:\n    pass\n\n\ndef get_menu(restaurant_id):')
  assert.equal((await run({ files: { 'order_service.py': t } })).verdict, 'Accepted')
})

// Intent: two defs in the two arms of one if are alternatives, so they are not "defined twice"; a wrong signature in either arm is still found
test('a function defined in both arms of an if is one definition, and a wrong signature in an arm is found', async () => {
  const arms = (second) => S.replace('def get_menu(restaurant_id):', `if now:\n    def get_menu(restaurant_id):\n        return None\nelse:\n    def get_menu(${second}):\n        return None\n\n\ndef _unused(restaurant_id):`).replace('from katta import', 'from katta import now,')
  const ok = await run({ files: { 'order_service.py': arms('restaurant_id') } })
  assert.deepEqual(ofCode(ok, 'contract_duplicate'), [])
  const bad = await run({ files: { 'order_service.py': arms('rid') } })
  assert.equal(ofCode(bad, 'contract_signature').length, 1)
})

// Intent: a contract function defined in both arms of an if is still owned by that one file, so the wiring checks run for it (the owner used to become unknown and a client that cannot reach it was let through)
test('wiring_client and wiring_reach still run for a contract function defined in both arms of an if', async () => {
  const arms = { 'order_service.py': S.replace('def get_menu(restaurant_id):', 'if now:\n    def get_menu(restaurant_id):\n        return None\nelse:\n    def get_menu(restaurant_id):\n        return None\n\n\ndef _unused(restaurant_id):').replace('from katta import', 'from katta import now,') }
  let r = await run({ files: arms, canvas: (c) => { c.nodes.find((n) => n.id === 'app').app = undefined } })
  assert.ok(ofCode(r, 'wiring_client').some((e) => e.message.startsWith('get_menu ')), JSON.stringify(r.errors))
  r = await run({ files: arms, canvas: without(['app', 'lb']) })
  assert.ok(ofCode(r, 'wiring_reach').some((e) => e.message.startsWith('get_menu ')), JSON.stringify(r.errors))
})

// Intent: an SDK name rebound by any binding form is not the SDK's, so a call through it must not be read as a wiring call (each form below was missed)
test('SDK names rebound by an annotation, for, with, an except clause or an import of another module are not read as SDK calls', async () => {
  const { getHost: host } = require('./judgeKit')
  const { judgeSubmission } = require('../judge/core/submission')
  const forms = {
    'an annotated assignment': 'from katta import call\ncall: object = print\ndef f():\n    return call("ghost")\n',
    'a for target': 'from katta import call\nfor call in []:\n    pass\ndef f():\n    return call("ghost")\n',
    'a with target': 'from katta import call\nwith open("x") as call:\n    pass\ndef f():\n    return call("ghost")\n',
    'an import as': 'from katta import call\nimport json as call\ndef f():\n    return call("ghost")\n',
    'a from-import of something else': 'from katta import call\nfrom json import loads as call\ndef f():\n    return call("ghost")\n',
    'a tuple assignment': 'from katta import call\ncall, other = 1, 2\ndef f():\n    return call("ghost")\n',
    'inside an if': 'from katta import call\nif True:\n    call = None\ndef f():\n    return call("ghost")\n',
  }
  for (const [what, src] of Object.entries(forms)) {
    let info
    await judgeSubmission(await host(), { files: { 'a.py': src }, parts: [], scenarios: [], afterCompile: (c) => { info = c.info; return { stage: 'done' } } })
    assert.ok(info && info['a.py'], `${what}: the file was read`)
    assert.deepEqual(info['a.py'].sdk, [], what)
  }
})

// Intent: Cache, Topic and Every are counted only where they are certain to run once; a file that runs exactly one of two in an if/else must not be refused as having two
test('a Cache(...) in both arms of an if is not counted as two, and a file with one only under a branch is not told it has none', async () => {
  const cache = (body) => `from katta import Cache\n${body}`
  const both = cache('import katta\nif katta.now():\n    c = Cache(ttl_seconds=300, eviction="lru", max_items=10)\nelse:\n    c = Cache(ttl_seconds=60, eviction="lru", max_items=10)\n')
  const r = await run({ files: { 'menu_cache.py': both } })
  assert.deepEqual([...ofCode(r, 'cache_shape')], [])
  // two direct ones are still two
  const twice = cache('a = Cache(ttl_seconds=300, eviction="lru", max_items=10)\nb = Cache(ttl_seconds=60, eviction="lru", max_items=10)\n')
  assert.match(ofCode(await run({ files: { 'menu_cache.py': twice } }), 'cache_shape')[0].message, /exactly one Cache\(\.\.\.\) line \(it has 2\)/)
  // and none at all is still none
  assert.match(ofCode(await run({ files: { 'menu_cache.py': cache('x = 1\n') } }), 'cache_shape')[0].message, /it has 0/)
  // the same for a topic and a schedule
  const topic = await run({ files: { 'order_events.py': 'from katta import Topic\nimport katta\nif katta.now():\n    t = Topic(mode="queue")\nelse:\n    t = Topic(mode="queue")\n' } })
  assert.deepEqual(ofCode(topic, 'topic_shape'), [])
  const sched = await run({ files: { 'expire_unpaid.py': 'from katta import Every\nimport katta\nif katta.now():\n    s = Every(minutes=5, call=("notifier", "expire_unpaid_orders"))\nelse:\n    s = Every(minutes=9, call=("notifier", "expire_unpaid_orders"))\n' } })
  assert.deepEqual(ofCode(sched, 'schedule_shape'), [])
})

// Intent: with any part described, every part without code is named on the HLD result, a part with no file at all included, and the files' language
// doesn't matter because no file is read (JUDGE.md 5.7)
test('with described parts, the HLD result names every part still to code, a part with no file included, whatever the language', async () => {
  const canvas = (c) => {
    c.nodes.find((n) => n.id === 'mc').label = 'Menu cache'
    c.nodes.find((n) => n.id === 'notif').label = 'Notifier'
    c.nodes.find((n) => n.id === 'notif2').label = 'Notifier 2'
    // a part with no file at all: a "missing file", which is not "described", but it is still code to write
    c.nodes.find((n) => n.id === 'db').file = undefined
  }
  const r = await run({ canvas, files: { 'orders_db.py': null, 'menu_cache.py': null, 'notifier.py': d.judge().templates.service }, notes: { mc: 'caches the menu' } })
  assert.equal(r.hld, true)
  assert.deepEqual(r.toCode.map((x) => x.part).sort(), ['db', 'mc', 'notif', 'notif2'])
  const wrongLanguage = await judgeDesign(await getHost(), { judge: d.judge(), canvas: (() => { const c = d.canvas(); canvas(c); return c })(), files: { ...d.files({ 'menu_cache.py': null, 'notifier.py': d.judge().templates.service }), language: 'java' }, mode: 'submit', lookup: d.lookup })
  assert.equal(wrongLanguage.verdict, r.verdict)
})

// Intent: end to end, an expect_query written with its `expect` key first still queries the store (it used to run as a plain expect and the query never ran)
test('an expect_query with its expect key first still runs the query', async () => {
  const step = (expect) => ({ expect, expect_query: 'get_menu', args: ['r1'] })
  const good = await run({ judge: (j) => { j.correctness[0].steps.push(step({ restaurant_id: 'r1', items: '$list' })) } })
  assert.equal(good.verdict, 'Accepted')
  // `items` exists only in the menu the query reads, not in the order the test's last call returned, so a plain expect would fail the good case
  const bad = await run({ judge: (j) => { j.correctness[0].steps.push(step({ restaurant_id: 'not-r1' })) } })
  assert.equal(bad.verdict, 'Wrong Answer')
  assert.equal(bad.failed.id, 'pay-and-store')
})
