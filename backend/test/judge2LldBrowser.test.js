// The browser's entry to the LLD judge (judge2/lld/browser.js, 23 section 9, L12): what Run answers in the reader's
// browser, run here with the same Python on the same files.
'use strict'

const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const YAML = require('yaml')

const browser = require('../judge2/lld/browser')
const DATA = require('../judge2/lld/browserData')
const { RUNTIME_FILES, runtimeFilePath } = require('../judge2/lld/runtime/files')
const { render, OUT } = require('../scripts/build-lld-browser-data')
const { design } = require('./judge2LldDesignKit')

const PROBLEM = path.join(__dirname, '../../content/problems2/url-shortener')
const read = (file) => YAML.parse(fs.readFileSync(path.join(PROBLEM, file), 'utf8'))
// Why only these three: they are all the browser is ever given
const data = { problem: read('problem.yaml'), lld: read('lld/lld.yaml'), visible: read('lld/tests.visible.yaml') }

let runtime
test.before(async () => {
  const { loadPyodide } = require('pyodide')
  const pyodide = await loadPyodide({ env: browser.PYODIDE_ENV, stdout: () => {}, stderr: () => {} })
  // Why from texts, as the web app does it: a runtime file missing from RUNTIME_FILES would fail here
  runtime = browser.createBrowserRuntime(pyodide, Object.fromEntries(RUNTIME_FILES.map((rel) => [rel, fs.readFileSync(runtimeFilePath(rel), 'utf8')])))
})

const run = (name, edit) => browser.runBrowser({ data, ...design(name, edit), runtime })

// Why: the browser has no files to read, so a changed capacity table or generic test must be generated again
// Why exactly these: what the judge reads when it loads (services.yaml and the ids' kinds since each service has its own numbers)
test('browserData.js holds the current capacity table and generic tests', () => {
  assert.strictEqual(fs.readFileSync(OUT, 'utf8'), render())
  assert.deepStrictEqual(Object.keys(DATA).sort(), ['capacity.yaml', 'components.json', 'services.yaml', 'tests/generic.yaml'])
})

// Why: Run must never judge with what only the server holds (21 section 7.4). The judge's own generic rows may be
// marked hidden: they are part of the judge's code, not of the problem, and Run leaves them out.
test('Run has none of the problem\'s hidden rows and no behaviour model, and runs visible tests only', async () => {
  const suite = browser.browserSuite(data)
  const hidden = new Set((read('lld/tests.hidden.yaml') || []).map((row) => row.id))
  assert.ok(hidden.size > 0)
  assert.deepStrictEqual(suite.tests.filter((t) => hidden.has(t.id)), [])
  assert.strictEqual(suite.model, null)
  assert.strictEqual(browser.browserSuite(data), suite, 'made once for one problem')
  const result = await run('correct/sql-on-conflict')
  assert.deepStrictEqual(result.results.filter((t) => t.visibility === 'hidden'), [])
})

// Why: the smallest drawing has one cache node, so the design needs two copies of it to pass "one unit down"
test('a reference solution is judged and a wrong one fails with the reader\'s own line', async () => {
  const good = await run('correct/sql-on-conflict')
  assert.deepStrictEqual(good.results.filter((t) => t.status === 'fail').map((t) => t.summary), [])
  assert.strictEqual(good.verdict, 'Accepted')
  assert.deepStrictEqual(good.notWritten, [])
  const bad = await run('wrong/missing-row-crash')
  assert.strictEqual(bad.verdict, 'Runtime Error')
  const failed = bad.results.find((t) => t.details?.error)
  assert.strictEqual(failed.details.error.file, 'link_server.py')
  assert.ok(failed.details.error.line > 0)
})

// Why: an empty handler is work not done yet, never a wrong answer (23 section 4)
test('an empty handler is "not written": its tests are skipped and the verdict is Incomplete', async () => {
  const empty = (files) => ({
    ...files,
    'link_server.py': [
      'from katta import APIRouter',
      'router = APIRouter()',
      '',
      '@router.get("/links/{c}")',
      'def open_link(c: str):',
      '    """Why a docstring: it must not count as a body."""',
      '    pass',
      '',
      '@router.post("/links", status_code=201)',
      'def create_link(body: dict):',
      '    raise NotImplementedError',
      '',
    ].join('\n'),
  })
  const result = await run('correct/sql-on-conflict', empty)
  assert.deepStrictEqual(result.notWritten, ['GET /links/{code}', 'POST /links'])
  assert.strictEqual(result.verdict, 'Incomplete')
  assert.deepStrictEqual(result.endpoints, { 'GET /links/{code}': 'not written', 'POST /links': 'not written' })
  assert.deepStrictEqual(result.results.filter((t) => t.status === 'fail'), [])
  assert.ok(result.results.some((t) => t.summary.includes('is not written yet')))
})

// Why: a file with a syntax error cannot be scanned; it must reach the judge and come back as Compile Error
test('a syntax error is a Compile Error at its line', async () => {
  const result = await run('correct/sql-on-conflict', (files) => ({ ...files, 'link_server.py': 'x = 1\ndef f(:\n' }))
  assert.strictEqual(result.verdict, 'Compile Error')
  assert.strictEqual(result.errors[0].file, 'link_server.py')
  assert.strictEqual(result.errors[0].line, 2)
})

// Why: the reader reads main.py on the code screen; it must name the part each caller's arrow goes to
test('main.py of a design sends each endpoint where the arrows go', () => {
  const made = browser.mainPyText({ problem: data.problem, canvas: design('correct/sql-on-conflict').canvas, runtime })
  assert.strictEqual(made.ok, true)
  assert.match(made.text, /@app\.get\("\/links\/\{code\}"/)
  assert.match(made.text, /enter\("lb"/)
})

// A design drawn by hand for the "not written" rule alone: parts [id, kind, file] and arrows [from, to], one caller "c"
const drawn = (parts, arrows) => ({
  parts: [{ id: 'c', kind: 'client', caller: 'customer' }, ...parts.map(([id, kind, file]) => ({ id, kind, file }))],
  arrows: arrows.map(([from, to]) => ({ from, to })),
})
const unwritten = (canvas, files) => browser.notWritten(runtime, data.problem, canvas, files)
const BOTH = ['GET /links/{code}', 'POST /links']

// Why: FastAPI code often splits routes over routers with a prefix; an empty one is still work not done
test('an empty route under a router prefix or an included router is "not written"', () => {
  const server = drawn([['s', 'server', 's.py']], [['c', 's']])
  const text = [
    'from katta import APIRouter',
    'BASE = "/links"',
    'reads = APIRouter(prefix=BASE)',
    '@reads.get("/{c}")',
    'def open_link(c: str):',
    '    pass',
    'router = APIRouter()',
    'router.include_router(reads)',
    'make = APIRouter()',
    '@make.post("/links")',
    'def create_link(body: dict):',
    '    ...',
    'router.include_router(make, prefix="")',
    '',
  ].join('\n')
  assert.deepStrictEqual(unwritten(server, { 's.py': text }), BOTH)
  const under = 'from katta import APIRouter\nr = APIRouter()\n@r.get("/{c}")\ndef a(c: str):\n    pass\nrouter = APIRouter()\nrouter.include_router(r, prefix="/links")\n'
  assert.deepStrictEqual(unwritten(server, { 's.py': under }), ['GET /links/{code}'])
  // a written one under a prefix is not "not written", and a router that is never included serves nothing
  assert.deepStrictEqual(unwritten(server, { 's.py': under.replace('    pass', '    return {}') }), [])
  assert.deepStrictEqual(unwritten(server, { 's.py': under.replace('router.include_router(r, prefix="/links")\n', '') }), [])
})

// Why: a scheduled or queue-fed function, a worker and a server's own `handler` answer no endpoint, so their empty
// bodies must not turn a deleted route into "not written"
test('only an empty function a request can reach makes an undeclared endpoint "not written"', () => {
  const empty = 'def handler(event, context=None):\n    pass\n'
  const server = 'from katta import APIRouter\nrouter = APIRouter()\n' + empty
  const behind = drawn([['s', 'server', 's.py'], ['q', 'queue', 'q.yaml'], ['f', 'function', 'f.py'], ['t', 'scheduler', 't.yaml'], ['g', 'function', 'g.py'], ['w', 'worker', 'w.py']],
    [['c', 's'], ['s', 'q'], ['q', 'f'], ['t', 'g'], ['q', 'w'], ['s', 'g']])
  assert.deepStrictEqual(unwritten(behind, { 's.py': server, 'f.py': empty, 'g.py': empty, 'w.py': empty }), [])
  const front = drawn([['gw', 'api-gateway', 'gw.yaml'], ['f', 'function', 'f.py']], [['c', 'gw'], ['gw', 'f']])
  assert.deepStrictEqual(unwritten(front, { 'f.py': empty }), BOTH)
  assert.deepStrictEqual(unwritten(front, { 'f.py': empty.replace('pass', 'return {}') }), [])
})

const sendOn = (made, endpoint, send, extra = {}) => browser.sendBrowser({ data, ...made, runtime, endpoint, send, ...extra })
const create = (made, body, extra) => sendOn(made, 'POST /links', { method: 'POST', path: '/links', body }, extra)
const open = (made, code, extra) => sendOn(made, 'GET /links/{code}', { method: 'GET', path: `/links/${code}` }, extra)
const LONG = 'https://ubereats.example/offers/diwali'

// Why (21 section 13 row 17): "Send a request" keeps the data between sends, until "Reset data" or an edit of the files
test('sent requests share data until a reset or an edit, and a Run in between does not disturb it', async () => {
  const made = design('correct/sql-on-conflict')
  const first = await create(made, { url: LONG, alias: 'diwali' })
  assert.strictEqual(first.rebuilt, true)
  assert.strictEqual(first.trace.response.status_code, 201)
  assert.deepStrictEqual(first.problems, [])
  assert.strictEqual(first.notWritten, false)
  assert.strictEqual(first.trace.hops[0].part, 'main.py')
  assert.ok(first.trace.hops.some((h) => h.part === 'link_server'))
  await run('correct/sql-on-conflict')
  const again = await create(made, { url: LONG, alias: 'diwali' })
  assert.strictEqual(again.rebuilt, false)
  assert.strictEqual(again.trace.response.status_code, 409)
  assert.deepStrictEqual(again.problems, [], 'a listed error fits the description')
  const opened = await open(made, 'diwali')
  assert.strictEqual(opened.trace.response.body.url, LONG)
  assert.strictEqual((await open(made, 'diwali', { reset: true })).trace.response.status_code, 404)
  await create(made, { url: LONG, alias: 'diwali' })
  const edited = { ...made, files: { ...made.files, 'link_server.py': `${made.files['link_server.py']}\n# edited\n` } }
  const after = await open(edited, 'diwali')
  assert.strictEqual(after.rebuilt, true)
  assert.strictEqual(after.trace.response.status_code, 404)
})

// Why: a broken file must come back with its line, and a wrong or endless handler as an answer, never as a hang
test('a send reports build errors, a crash with the reader\'s line, an endless loop and a wrong body', async () => {
  const broken = await open(design('correct/sql-on-conflict', (f) => ({ ...f, 'link_server.py': 'x = 1\ndef f(:\n' })), 'abcd')
  assert.strictEqual(broken.ok, false)
  assert.strictEqual(broken.stage, 'build')
  assert.strictEqual(broken.errors[0].line, 2)
  const server = (body) => design('correct/sql-on-conflict', (f) => ({
    ...f,
    'link_server.py': `from katta import APIRouter\nrouter = APIRouter()\n\n@router.get("/links/{code}")\ndef open_link(code: str):\n${body}\n`,
  }))
  const crash = await open(server('    print("looking up", code)\n    return {}["missing"]'), 'abcd')
  assert.strictEqual(crash.trace.response.status_code, 500)
  assert.strictEqual(crash.trace.error.file, 'link_server.py')
  assert.ok(crash.trace.error.line > 0)
  assert.deepStrictEqual(crash.trace.logs, ['looking up abcd'])
  const endless = await open(server('    while True:\n        code = code'), 'abcd')
  assert.strictEqual(endless.trace.error.kind, 'TimeLimitExceeded')
  const wrong = await open(server('    return {"code": code}'), 'abcd')
  assert.deepStrictEqual(wrong.problems, ['body.url: required field is missing'])
  const empty = await open(server('    pass'), 'abcd')
  assert.strictEqual(empty.notWritten, true)
})

// Why: main.py refuses what the description's types refuse, so there is no answer of the reader's to compare
test('the answer check has nothing to say about a request main.py refused', () => {
  assert.strictEqual(browser.answerProblems(data.problem, 'GET /links/{code}', { status_code: 422, body: {} }), null)
  assert.strictEqual(browser.answerProblems(data.problem, 'GET /links/{code}', null), null)
  assert.match(browser.answerProblems(data.problem, 'GET /links/{code}', { status_code: 201, body: {} })[0], /lists no 201/)
  assert.match(browser.answerProblems(data.problem, 'GET /links/{code}', { status_code: 404, body: { error: 'nope' } })[0], /not_found/)
})
