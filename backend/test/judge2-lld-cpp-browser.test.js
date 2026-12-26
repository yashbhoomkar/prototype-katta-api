// The browser's entry with a C++ design (judge2/lld/browser.js `cpp`): Run, "Send a request" and main.py, over the same pieces the page's
// worker loads once a reader has chosen C++.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const YAML = require('yaml')
const browser = require('../judge2/lld/browser')
const { RUNTIME_FILES, FOREIGN_FILES, runtimeFilePath } = require('../judge2/lld/runtime/files')
const { ForeignHost } = require('../judge2/lld/foreign/host')
const { writtenRoutes } = require('../judge2/lld/cpp/starter')
const { compileCanvas } = require('../judge2/lld/cpp/design')
const { readCanvas } = require('../judge2/lld/build/canvas')
const { loadDesigns } = require('../judge2/lld/calibrate/designs')
const { skip } = require('./judge2LldCppKit')

const ROOT = path.join(__dirname, '../../content/problems2')
const read = (file) => YAML.parse(fs.readFileSync(path.join(ROOT, 'amazon-stock', file), 'utf8'))
const data = { problem: read('problem.yaml'), lld: read('lld/lld.yaml'), visible: read('lld/tests.visible.yaml') }
const { design } = loadDesigns('amazon-stock', { root: ROOT })
const texts = (list) => Object.fromEntries(list.map((rel) => [rel, fs.readFileSync(runtimeFilePath(rel), 'utf8')]))

let runtime
test.before(async () => {
  const { loadPyodide } = require('pyodide')
  const pyodide = await loadPyodide({ env: browser.PYODIDE_ENV, stdout: () => {}, stderr: () => {} })
  runtime = browser.createBrowserRuntime(pyodide, texts(RUNTIME_FILES))
})
// what the worker sends: the design with its programs
async function made(name, edit) {
  const { canvas, files } = design(name, edit)
  const { ok, programs, errors } = await compileCanvas({ canvas, files })
  assert.ok(ok, JSON.stringify(errors))
  return { canvas, files, cpp: { programs, writtenRoutes } }
}

test('Run and Send in C++: judged after the runtime was made ready, and Python still runs on it', { skip }, async () => {
  const good = await made('correct/sql-stock-lock@cpp')
  // Why: without this a mistake in the worker would look like the reader's
  await assert.rejects(browser.runBrowser({ data, runtime, ...good }), /not made ready/)
  runtime.enableForeign({ sources: texts(FOREIGN_FILES), host: new ForeignHost() })
  const result = await browser.runBrowser({ data, runtime, ...good })
  assert.deepEqual([result.verdict, result.notWritten], ['Accepted', []], JSON.stringify(result.results.filter((t) => t.status === 'fail').map((t) => t.summary)))
  const endpoint = data.problem.endpoints[0]
  const example = endpoint.examples.find((x) => x.response.status < 300)
  const at = endpoint.path.replace(/\{(\w+)\}/g, (_, name) => example.request.path[name])
  const send = { method: endpoint.method, path: at, body: example.request.body }
  const reply = await browser.sendBrowser({ data, runtime, ...good, endpoint: `${endpoint.method} ${endpoint.path}`, send })
  assert.deepEqual([reply.ok, reply.rebuilt, reply.trace.response.status_code, reply.notWritten], [true, true, endpoint.response.status, false], JSON.stringify(reply))
  assert.equal((await browser.sendBrowser({ data, runtime, ...good, endpoint: `${endpoint.method} ${endpoint.path}`, send })).rebuilt, false)
  assert.equal((await browser.runBrowser({ data, runtime, ...design('correct/sql-stock-lock') })).verdict, 'Accepted')
})

test('an endpoint that still calls not_written() is "not written", not a crash', { skip }, async () => {
  const half = await made('correct/sql-stock-lock@cpp', (files) => Object.fromEntries(Object.entries(files).map(([name, text]) => [name, name === 'stock_server.cpp' ? text.replace(/(app\.get\([^]*?\{\n)/, '$1    not_written();\n') : text])))
  const result = await browser.runBrowser({ data, runtime, ...half })
  assert.equal(result.notWritten.length, 1, JSON.stringify(result.notWritten))
  assert.match(result.notWritten[0], /^GET /)
  assert.notEqual(result.verdict, 'Accepted')
})

test('main.py is the same for both languages, and a function cannot be C++ yet', () => {
  const [python, cpp] = [design('correct/sql-stock-lock'), design('correct/sql-stock-lock@cpp')]
  const text = browser.mainPyText({ problem: data.problem, canvas: python.canvas, runtime }).text
  assert.ok(text.length > 100)
  assert.equal(browser.mainPyText({ problem: data.problem, canvas: cpp.canvas, runtime, language: 'cpp' }).text, text)
  const canvas = { parts: [{ id: 'f', kind: 'function' }], arrows: [] }
  assert.match(readCanvas(canvas, 'cpp').errors[0].message, /cannot be written in C\+\+ yet/)
  assert.deepEqual(readCanvas(canvas).errors, [])
})
