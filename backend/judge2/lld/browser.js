'use strict'
// Why this file exists: the browser's one entry to the LLD judge (23-LLD-JUDGE-PLAN.md sections 4 and 9; 21 section 7.4:
// Run is the visible tests in the reader's browser, never saved). The web app's worker gives it a Pyodide, the problem's
// public files and the reader's design; it answers with the same LldResult the server builds, from the same code.
// It also answers "Send a request" (21 section 5): the reader's own request through main.py, on the same design.
// Why it takes no hidden rows and no model: it has no way to receive them, so a Run can never judge with them
// (21 section 7.4). Race answers are then judged by the written expectations only.
// Why no file is read here: the few files the judge reads when it loads are served to the bundle from browserData.js
// (the web build stands in for `fs`); everything else arrives as arguments.
const { judgeDesign } = require('./runner/runner')
const { buildDesign } = require('./build/build')
const { checkWiring } = require('./wiring/wiring')
const { shapeProblems } = require('./contract/payload')
const { prepareSuite } = require('./runner/suite')
const { loadLatencyTable } = require('./load/latencyTable')
const { readCanvas, frontdoorFromCanvas, entryArrows, CODE_KINDS } = require('./build/canvas')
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

def _name(node):
    return node.id if isinstance(node, ast.Name) else node.attr if isinstance(node, ast.Attribute) else None

# a text written in place or as a module-level name; None when it is only known by running the code
def _text(node, texts):
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    return texts.get(node.id) if isinstance(node, ast.Name) else None

def _prefix(call, texts, at):
    for k in call.keywords:
        if k.arg == 'prefix':
            return _text(k.value, texts)
    return _text(call.args[at], texts) if len(call.args) > at else ''

# The routes of the router the server serves, with their full paths, read in the file's order as the runtime builds them
# (katta/frontdoor/api.py): a router's own prefix, then include_router, which copies the routes the other router has by
# then. A route whose path cannot be read is left out, so it is judged and never called "not written".
def _routes(tree):
    texts, routers = {}, {}
    for n in tree.body:
        if isinstance(n, (ast.Assign, ast.AnnAssign)):
            target = n.targets[0] if isinstance(n, ast.Assign) else n.target
            if not isinstance(target, ast.Name):
                continue
            if isinstance(n.value, ast.Call) and _name(n.value.func) == 'APIRouter':
                routers[target.id] = (_prefix(n.value, texts, 0), [])
            elif _text(n.value, texts) is not None:
                texts[target.id] = _text(n.value, texts)
        elif isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):
            for d in n.decorator_list:
                if isinstance(d, ast.Call) and isinstance(d.func, ast.Attribute) and d.func.attr in _METHODS and d.args:
                    own = routers.get(_name(d.func.value))
                    path = _text(d.args[0], texts)
                    if own and own[0] is not None and path is not None:
                        own[1].append([d.func.attr.upper(), own[0] + path, _empty(n)])
        elif isinstance(n, ast.Expr) and isinstance(n.value, ast.Call) and _name(n.value.func) == 'include_router':
            call = n.value
            own = routers.get(_name(getattr(call.func, 'value', None)))
            other = routers.get(_name(call.args[0])) if call.args else None
            extra = _prefix(call, texts, 1)
            if own and other and own[0] is not None and extra is not None:
                own[1].extend([m, own[0] + extra + p, e] for m, p, e in list(other[1]))
    served = routers.get('router') or (next(iter(routers.values())) if len(routers) == 1 else None)
    return served[1] if served else []

# The HTTP functions a function app declares (\`@app.route(...)\`): with no \`methods\` a route answers each one
def _app_routes(tree):
    out = []
    for n in tree.body:
        if not isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        for d in n.decorator_list:
            if not (isinstance(d, ast.Call) and isinstance(d.func, ast.Attribute) and d.func.attr == 'route'):
                continue
            given = {k.arg: k.value for k in d.keywords}
            route = given.get('route', d.args[0] if d.args else None)
            path = n.name if route is None else _text(route, {})
            methods = given.get('methods')
            listed = [_text(m, {}) for m in methods.elts] if isinstance(methods, (ast.List, ast.Tuple)) else [m.upper() for m in _METHODS]
            if path is not None:
                out.extend([m.upper(), '/' + path.strip('/'), _empty(n)] for m in listed if m)
    return out

def _scan(sources):
    routes, functions, apps = [], [], []
    for path, text in sources.items():
        try:
            tree = ast.parse(text)
        except (SyntaxError, ValueError):
            continue
        routes.extend(_routes(tree))
        apps.extend([path, *route] for route in _app_routes(tree))
        for n in tree.body:
            if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == 'handler':
                functions.append([path, _empty(n)])
    return {'routes': routes, 'functions': functions, 'apps': apps}
`

// Why parameter names are dropped: `/links/{c}` in the code is the same route as `/links/{code}` in the description
const routeKey = (method, path) => `${method} ${String(path).replace(/\{[^}/]*\}/g, '{}')}`

// The kinds a request passes through on its way to a function. Why not a server or a queue: a function behind one of
// them is run by that part's own code or messages, never as the answer to a caller's request
const FRONT_KINDS = new Set(['load-balancer', 'api-gateway', 'cdn', 'waf', 'dns'])

// The files of the `function` parts a caller's request can reach: the arrows are followed from the callers' apps through
// front-door parts only. Why it matters: a scheduled or queue-fed function answers no endpoint, so its empty handler
// says nothing about whether one is written
function frontFunctionFiles({ parts, clients, arrows }) {
  const byId = new Map(parts.map((p) => [p.id, p]))
  const out = new Map()
  for (const a of arrows) out.set(a.from, [...(out.get(a.from) || []), a.to])
  const todo = clients.flatMap((c) => out.get(c.id) || [])
  const seen = new Set()
  const files = new Set()
  while (todo.length) {
    const id = todo.pop()
    const part = byId.get(id)
    if (seen.has(id) || !part) continue
    seen.add(id)
    if (part.kind === 'function') files.add(part.file)
    else if (FRONT_KINDS.has(part.kind)) todo.push(...(out.get(id) || []))
  }
  return files
}

// A C++ design comes with `cpp`: { programs: { file: { hash, wasm } }, writtenRoutes }, on a runtime that enableForeign made ready.
// Why one object and not a language: without its programs a C++ design cannot be judged, so neither can be forgotten
const languageOf = (cpp) => (cpp ? 'cpp' : 'python')

// The endpoints whose handler is still empty (23 section 4: "not written"): every route that declares the endpoint is
// empty; or no server declares it, a request can reach a function and every such function's handler is empty.
// Why nothing is "not written" when the code cannot be found at all: a deleted route answers 404, a real failure.
// cpp: a C++ design is read by its own scan of the text (cpp/starter.js), which the page loads only then
function notWritten(runtime, problem, canvas, files, cpp) {
  const read = readCanvas(canvas, languageOf(cpp))
  const code = read.parts.filter((p) => CODE_KINDS.has(p.kind) && typeof files[p.file] === 'string')
  if (!code.length || !problem || !Array.isArray(problem.endpoints)) return []
  const sources = Object.fromEntries(code.map((p) => [p.file, files[p.file]]))
  // Why as a JSON string literal inside the trusted snippet: the reader's text is data to it, never source
  const found = cpp ? { routes: cpp.writtenRoutes(sources), functions: [], apps: [] } : runtime.evalTrusted(`${SCAN}\n_scan(json.loads(${JSON.stringify(JSON.stringify(sources))}))`)
  const declared = new Map()
  for (const [method, path, empty] of found.routes) {
    const key = routeKey(method, path)
    declared.set(key, (declared.get(key) ?? true) && empty)
  }
  const front = frontFunctionFiles(read)
  // Why only the apps a caller reaches: a function behind a queue or a server answers no endpoint
  for (const [path, method, route, empty] of found.apps) {
    const key = routeKey(method, route)
    if (front.has(path)) declared.set(key, (declared.get(key) ?? true) && empty)
  }
  const reached = found.functions.filter(([path]) => front.has(path))
  const functionsEmpty = reached.length > 0 && reached.every(([, empty]) => empty)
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
async function runBrowser({ data, canvas, files, runtime, cpp }) {
  const suite = browserSuite(data)
  const missing = notWritten(runtime, suite.problem, canvas, files, cpp)
  const result = await judgeDesign({ canvas, files, language: languageOf(cpp), programs: cpp?.programs, suite: skipUnwritten(suite, missing), runtime, latency: loadLatencyTable(), include: 'visible' })
  const endpoints = { ...result.endpoints }
  for (const key of missing) if (endpoints[key] !== 'failed') endpoints[key] = 'not written'
  const incomplete = missing.length && result.verdict === 'Accepted'
  return { ...result, verdict: incomplete ? 'Incomplete' : result.verdict, endpoints, notWritten: missing }
}

// The read-only main.py of a design, as the judge would build it: { ok, text, error } (katta/entry.py main_py).
// Why from the same canvas reading as the judge: the reader must see the file their requests really go through (21 D7)
function mainPyText({ problem, canvas, runtime, language }) {
  const read = readCanvas(canvas, language)
  const { frontdoor } = frontdoorFromCanvas(problem, read.clients, entryArrows(read.parts, read.arrows))
  return runtime.mainPy(frontdoor)
}

// Why one second: a reader's sends are one after another, so queued work of the last one (a worker, a schedule, a push)
// must have had time to run before the next one looks for what it wrote
const SEND_GAP_MS = 1000
// Why one name: one panel per worker, and the worker lives for one problem
const SEND_SESSION = 'panel'

// Why kept for the runtime: building imports and checks all the reader's code, and most sends follow one with the same
// design (CLAUDE.md: optimal code). The key is the exact input, so an edit builds again
const sendBuilds = new WeakMap()

// The world's setup for one design, or the build or wiring errors that stop it: the same two checks, in the same order,
// as a Run and a Submit make before any request
async function sendSetup(suite, canvas, files, runtime, cpp) {
  const key = JSON.stringify([languageOf(cpp), canvas, files])
  const held = sendBuilds.get(runtime)
  if (held && held.key === key && held.suite === suite) return held.out
  const latency = loadLatencyTable()
  // Why here too: building a world starts the programs
  if (cpp) runtime.addPrograms(cpp.programs)
  const built = await buildDesign({ canvas, files, language: languageOf(cpp), programs: cpp?.programs, problem: suite.problem, runtime, latency, seed: suite.seed, outsideRate: suite.outsideRate, outsideFile: suite.outsideFile })
  let out
  if (!built.ok) out = { stage: 'build', errors: built.errors }
  else {
    const wiring = checkWiring(built)
    const sources = () => Object.fromEntries(Object.entries(built.workspace.python).map(([path, m]) => [path, m.source]).concat(Object.entries(built.workspace.cpp)))
    // Why the same fields as runner.js worldSetup: a sent request must meet the world the tests meet
    out = wiring.ok
      ? { setup: { seed: suite.seed, files: sources(), parts: built.parts, latency, frontdoor: built.frontdoor } }
      : { stage: 'wiring', errors: wiring.errors }
  }
  sendBuilds.set(runtime, { key, suite, out })
  return out
}

// Does the answer fit the description? [] when it does, else one sentence per difference; null when there is nothing to
// compare with (no answer, or main.py refused the request before any of the reader's code).
function answerProblems(problem, endpoint, response) {
  const described = ((problem && problem.endpoints) || []).find((e) => `${e.method} ${e.path}` === endpoint)
  if (!described || !response || response.status_code === 422) return null
  const status = response.status_code
  if (described.response && status === described.response.status) {
    if (!described.response.body) return []
    return shapeProblems(described.response.body, response.body).map((p) => `${p.at}: ${p.message}`)
  }
  // Why by status and code: an error's body is `{ "error": code }`, the two things the description lists
  const listed = (described.errors || []).filter((e) => e.status === status)
  if (!listed.length) return [`the description lists no ${status} answer for this request`]
  const code = response.body && response.body.error
  return listed.some((e) => e.code === code) ? [] : [`a ${status} here has the error ${listed.map((e) => e.code).join(' or ')}`]
}

// "Send a request" (21 sections 5 and 13 row 17): one request of the reader's own through main.py, in a world that keeps
// its data until `reset` or until the files or the drawing change. send: { method, path, query?, headers?, body? };
// endpoint: the "METHOD path" of the description it was made from.
// Returns { ok: false, stage, errors } for a design that does not build or wire, else { ok: true, rebuilt (the data
// starts empty), trace, background (what ran on its own since the last send), problems, notWritten }.
async function sendBrowser({ data, canvas, files, runtime, endpoint, send, reset = false, cpp }) {
  const suite = browserSuite(data)
  const made = await sendSetup(suite, canvas, files, runtime, cpp)
  if (!made.setup) return { ok: false, stage: made.stage, errors: made.errors }
  const reply = runtime.sendRequest({ ...made.setup, session: SEND_SESSION, reset, advance_ms: SEND_GAP_MS, send })
  // Why a build error: the Python world refused a part's file, which is the reader's and named with its line
  if (!reply.ok) return { ok: false, stage: 'build', errors: reply.violations }
  return {
    ok: true,
    rebuilt: reply.rebuilt,
    trace: reply.trace,
    background: reply.deliveries,
    problems: answerProblems(suite.problem, endpoint, reply.trace && reply.trace.response),
    notWritten: notWritten(runtime, suite.problem, canvas, files, cpp).includes(endpoint),
  }
}

module.exports = { runBrowser, sendBrowser, mainPyText, createBrowserRuntime, browserSuite, notWritten, answerProblems, PYODIDE_ENV, RUNTIME_ROOT }
