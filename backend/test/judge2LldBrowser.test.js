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
test('browserData.js holds the current capacity table and generic tests', () => {
  assert.strictEqual(fs.readFileSync(OUT, 'utf8'), render())
  assert.deepStrictEqual(Object.keys(DATA).sort(), ['capacity.yaml', 'tests/generic.yaml'])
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
