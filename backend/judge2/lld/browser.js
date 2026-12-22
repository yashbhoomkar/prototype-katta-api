'use strict'
// Why this file exists: the browser's one entry to the LLD judge (23-LLD-JUDGE-PLAN.md sections 4 and 9; 21 section 7.4:
// Run is the visible tests in the reader's browser, never saved). The web app's worker gives it a Pyodide, the problem's
// public files and the reader's design; it answers with the same LldResult the server builds, from the same code.
// Why it takes no hidden rows and no model: it has no way to receive them, so a Run can never judge with them
// (21 section 7.4). Race answers are then judged by the written expectations only.
// Why no file is read here: the few files the judge reads when it loads are served to the bundle from browserData.js
// (the web build stands in for `fs`); everything else arrives as arguments.
const { judgeDesign } = require('./runner/runner')
const { prepareSuite } = require('./runner/suite')
const { loadLatencyTable } = require('./load/latencyTable')
const { readCanvas, frontdoorFromCanvas, CODE_KINDS } = require('./build/canvas')
const { PythonRuntime, RUNTIME_ROOT, PYODIDE_ENV } = require('./env/pyodideNode')

// Puts the Python runtime into the browser's Pyodide and returns the judge's runtime over it.
// sources: { 'katta/world.py': text, ... } for every entry of runtime/files.js RUNTIME_FILES.
// Why its own writer: env/pyodideNode.js reads the same list from disk, which the browser does not have.
function createBrowserRuntime(pyodide, sources) {
  for (const [rel, text] of Object.entries(sources)) {
    const target = `${RUNTIME_ROOT}/${rel}`
    pyodide.FS.mkdirTree(target.slice(0, target.lastIndexOf('/')))
    pyodide.FS.writeFile(target, text)
  }
  pyodide.runPython(`import sys\nif ${JSON.stringify(RUNTIME_ROOT)} not in sys.path: sys.path.insert(0, ${JSON.stringify(RUNTIME_ROOT)})`)
  return new PythonRuntime(pyodide)
}

// Why cached on the problem's own object: the worker lives for many Runs, and parsing and checking the rows again for
// each one would repeat the same work (CLAUDE.md: optimal code)
const suites = new WeakMap()

// The visible suite of a problem from its public files: { problem, lld, visible } (parsed YAML).
// Why it throws on a broken file: no design can be judged fairly then, and it is never the reader's mistake
function browserSuite(data) {
  let suite = suites.get(data)
  if (!suite) {
    suite = prepareSuite({ problem: data.problem, lld: data.lld, visible: data.visible, hidden: [], model: null })
    if (suite.errors.length) throw new Error(`the LLD files of this problem cannot be judged with:\n${suite.errors.join('\n')}`)
    suite = { ...suite, problem: data.problem }
    suites.set(data, suite)
  }
  return suite
}

// Finds, in the reader's code files, every route and every function handler and whether its body is still empty.
// Why parsed with `ast` and never imported: the text is only read, so none of the reader's code runs here.
// Why in Python: only Python's own parser reads Python the way the judge does.
const SCAN = `
import ast, json
_METHODS = {'get', 'post', 'put', 'patch', 'delete'}

def _empty(fn):
    body = fn.body
    if body and isinstance(body[0], ast.Expr) and isinstance(body[0].value, ast.Constant) and isinstance(body[0].value.value, str):
        body = body[1:]
    for s in body:
        if isinstance(s, ast.Pass) or (isinstance(s, ast.Expr) and isinstance(s.value, ast.Constant) and s.value.value is Ellipsis):
            continue
        if isinstance(s, ast.Raise) and getattr(getattr(s.exc, 'func', s.exc), 'id', None) == 'NotImplementedError':
            continue
        return False
    return True

def _scan(sources):
    routes, functions = [], []
    for path, text in sources.items():
        try:
            tree = ast.parse(text)
        except (SyntaxError, ValueError):
            continue
        for n in tree.body:
            if not isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            for d in n.decorator_list:
                if isinstance(d, ast.Call) and isinstance(d.func, ast.Attribute) and d.func.attr in _METHODS and d.args and isinstance(d.args[0], ast.Constant):
                    routes.append([d.func.attr.upper(), str(d.args[0].value), _empty(n)])
            if n.name == 'handler':
                functions.append([path, _empty(n)])
    return {'routes': routes, 'functions': functions}
`

// Why parameter names are dropped: `/links/{c}` in the code is the same route as `/links/{code}` in the description
const routeKey = (method, path) => `${method} ${String(path).replace(/\{[^}/]*\}/g, '{}')}`

// The endpoints whose handler is still empty (23 section 4: "not written"): every route that declares the endpoint is
// empty; or no server declares it, a function is in the design and every function's handler is empty.
// Why nothing is "not written" when the code cannot be found at all: a deleted route answers 404, a real failure.
function notWritten(runtime, problem, canvas, files) {
  const code = readCanvas(canvas).parts.filter((p) => CODE_KINDS.has(p.kind) && typeof files[p.file] === 'string')
  if (!code.length || !problem || !Array.isArray(problem.endpoints)) return []
  const sources = Object.fromEntries(code.map((p) => [p.file, files[p.file]]))
  // Why as a JSON string literal inside the trusted snippet: the reader's text is data to it, never source
  const found = runtime.evalTrusted(`${SCAN}\n_scan(json.loads(${JSON.stringify(JSON.stringify(sources))}))`)
  const declared = new Map()
  for (const [method, path, empty] of found.routes) {
    const key = routeKey(method, path)
    declared.set(key, (declared.get(key) ?? true) && empty)
  }
  const functionsEmpty = found.functions.length > 0 && found.functions.every(([, empty]) => empty)
  return problem.endpoints
    .filter((e) => declared.get(routeKey(e.method, e.path)) ?? functionsEmpty)
    .map((e) => `${e.method} ${e.path}`)
}

// Every endpoint a test sends to, its set-up included. Why walked, not read from `endpoints`: a generated row lists only
// the endpoint it is about, and its set-up may send to another one.
function sentBy(test) {
  const out = new Set(test.endpoints)
  const walk = (v) => {
    if (Array.isArray(v)) v.forEach(walk)
    else if (v && typeof v === 'object') {
      if (typeof v.endpoint === 'string') out.add(v.endpoint)
      Object.values(v).forEach(walk)
    }
  }
  walk(test.steps)
  walk(test.runs)
  return out
}

// The suite with every test that needs an unwritten endpoint marked skipped.
// Why skipped, not failed (23 section 4): the reader has not written it yet, so there is nothing to judge
function skipUnwritten(suite, missing) {
  if (!missing.length) return suite
  const tests = suite.tests.map((t) => {
    if (t.skip) return t
    const sent = sentBy(t)
    const at = missing.find((key) => sent.has(key))
    return at ? { ...t, skip: `${at} is not written yet` } : t
  })
  return { ...suite, tests }
}

// Run for LLD: the visible tests of one design, in this browser. data: see browserSuite; canvas, files: the reader's
// (build/canvas.js); runtime: createBrowserRuntime's. Returns the LldResult plus `notWritten` (endpoint keys).
// Why the verdict is Incomplete when something is unwritten and nothing that ran failed (23 section 4): "Accepted" would
// claim endpoints that were never tried.
async function runBrowser({ data, canvas, files, runtime }) {
  const suite = browserSuite(data)
  const missing = notWritten(runtime, suite.problem, canvas, files)
  const result = await judgeDesign({ canvas, files, suite: skipUnwritten(suite, missing), runtime, latency: loadLatencyTable(), include: 'visible' })
  const endpoints = { ...result.endpoints }
  for (const key of missing) if (endpoints[key] !== 'failed') endpoints[key] = 'not written'
  const incomplete = missing.length && result.verdict === 'Accepted'
  return { ...result, verdict: incomplete ? 'Incomplete' : result.verdict, endpoints, notWritten: missing }
}

// The read-only main.py of a design, as the judge would build it: { ok, text, error } (katta/entry.py main_py).
// Why from the same canvas reading as the judge: the reader must see the file their requests really go through (21 D7)
function mainPyText({ problem, canvas, runtime }) {
  const read = readCanvas(canvas)
  const { frontdoor } = frontdoorFromCanvas(problem, read.clients, read.arrows)
  return runtime.mainPy(frontdoor)
}

module.exports = { runBrowser, mainPyText, createBrowserRuntime, browserSuite, notWritten, PYODIDE_ENV, RUNTIME_ROOT }
