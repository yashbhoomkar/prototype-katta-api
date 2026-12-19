// Tests of the endpoints of a judge file (JUDGE.md 3.1, 5.1, 5.3.1, 8.1): a reader may write a problem's functions as a small FastAPI-like server,
// where the routes are the contract. Why they run real Python: which function serves a route is read by Python from the same ast the checker walks,
// and the run must call what the static checks accepted; every test runs a whole design through judgeDesign, the way Submit does.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')
const { loadArticles } = require('../services/articleStore')
const { loadProblems } = require('../services/problemStore')
const { loadJudges } = require('../services/judgeStore')
const { publicJudge, validateJudge } = require('../models/Judge')
const { judge: runJudge } = require('./judgeKit')
const { runDesign } = require('./calibration/kit')
const url = require('./calibration/urlShortener')

const contentRoot = path.join(__dirname, '..', '..', 'content')
const judgeStore = loadJudges(path.join(contentRoot, 'judges'), loadProblems(path.join(contentRoot, 'problems'), loadArticles(path.join(contentRoot, 'articles'))))
const judgeFile = () => structuredClone(judgeStore.bySlug.get('url-shortener').data)

const REDIRECT = url.SOURCES['redirect_service.py']
const LINKS = url.SOURCES['link_service.py']

// the reference written as a server: routes, other function names, the parameters of create in another order, and HTTPException with the problem's statuses
const SERVER_REDIRECT = REDIRECT.replace('import db, cache, now, UserError', 'import db, cache, now, app, HTTPException')
  .replace('def open_link(code):', '@app.get("/links/{code}")\ndef fetch_target(code):')
  .replace('UserError("not_found")', 'HTTPException(404, "not_found")')
  .replace('UserError("gone")', 'HTTPException(410, "gone")')
const SERVER_LINKS = LINKS.replace('import db, new_id, now, UserError', 'import db, new_id, now, app, HTTPException')
  .replace('def create_link(url, alias, expires_in_s, idempotency_key):', '@app.post("/links")\ndef make_short_link(idempotency_key, expires_in_s, alias, url):')
  .replace('UserError("alias_taken")', 'HTTPException(409, "alias_taken")')

// the full judge file and the reference design with some files changed; `edit` changes the judge file (a fresh copy every time)
const run = (changes = {}, edit) => {
  const j = judgeFile()
  if (edit) edit(j)
  return runDesign({ judge: j, canvas: url.canvas(), files: url.files(changes), lookup: url.lookup })
}
const serverFiles = { 'redirect_service.py': SERVER_REDIRECT, 'link_service.py': SERVER_LINKS }
const ofCode = (r, code) => (r.errors || []).filter((e) => e.code === code)

// Intent: the judge file's endpoints are what the public judge serves, so the editor and the browser's Run know them
test('the url-shortener judge file lists its two endpoints, and the public judge serves them', () => {
  const pub = publicJudge(judgeFile())
  const http = Object.fromEntries(pub.functions.map((f) => [f.name, f.http]))
  assert.deepEqual(http.create_link, { method: 'POST', path: '/links', status: 200, errors: [{ code: 'alias_taken', status: 409 }] })
  assert.deepEqual(http.open_link, { method: 'GET', path: '/links/{code}', status: 200, errors: [{ code: 'not_found', status: 404 }, { code: 'gone', status: 410 }] })
})

// Intent: the reference the site serves has no decorator, and it is judged exactly as before
test('the untouched reference (plain functions, UserError) is still Accepted', async () => {
  const r = await run()
  assert.equal(r.verdict, 'Accepted', r.message)
  assert.equal(r.hiddenPassed, true)
})

// Intent: the whole point of the feature: routes, other names, another parameter order and HTTPException are Accepted, hidden tests and scale tests included
test('the reference rewritten as a server (routes, other function names, HTTPException) is Accepted on Submit', async () => {
  const r = await run(serverFiles)
  assert.equal(r.verdict, 'Accepted', r.message || JSON.stringify(r.errors))
  assert.equal(r.passed, r.total)
  assert.equal(r.hiddenPassed, true)
})

// Intent: a file saved before routes existed keeps working next to a file that uses them (one plain, one routed)
test('a plain function with the contract name and a routed one can serve the two endpoints of one design', async () => {
  const r = await run({ 'redirect_service.py': SERVER_REDIRECT })
  assert.equal(r.verdict, 'Accepted', r.message || JSON.stringify(r.errors))
})

// Intent: a function under a route may keep the contract's own name too
test('a routed function may have the contract name', async () => {
  const r = await run({ 'redirect_service.py': SERVER_REDIRECT.replace('fetch_target', 'open_link') })
  assert.equal(r.verdict, 'Accepted', r.message || JSON.stringify(r.errors))
})

// ---- Compile Errors ----

// Intent: the same endpoint in two files is named with both places, and the error sits on each file's line
test('compile error: the same endpoint served in two files', async () => {
  const r = await run({ ...serverFiles, 'link_service.py': SERVER_LINKS + '\n\n@app.get("/links/{code}")\ndef again(code):\n    return {"code": code, "url": "x"}\n' })
  const dup = ofCode(r, 'contract_duplicate')
  assert.equal(r.verdict, 'Compile Error')
  assert.deepEqual(dup.map((e) => e.file).sort(), ['link_service.py', 'redirect_service.py'])
  assert.match(dup[0].message, /^GET \/links\/\{code\} is served more than once \(/)
  assert.ok(dup.every((e) => e.line > 0))
})

// Intent: the same endpoint twice in one file (a route and a plain function of the contract name) is also a duplicate
test('compile error: a route and a plain function of the contract name in one file', async () => {
  const r = await run({ ...serverFiles, 'link_service.py': SERVER_LINKS + '\n\ndef create_link(url, alias, expires_in_s, idempotency_key):\n    return None\n' })
  assert.equal(ofCode(r, 'contract_duplicate').length, 2)
})

// Intent: a route the problem does not list is refused; a method or a parameter name that is only slightly off is named as the close match
test('compile error: a route the problem does not list, with the close match when only the method or a path parameter differs', async () => {
  let r = await run({ 'redirect_service.py': SERVER_REDIRECT + '\n\n@app.get("/links")\ndef all_links():\n    return []\n' })
  assert.equal(ofCode(r, 'route_unlisted')[0].message, 'GET /links is not an endpoint of this problem; did you mean POST /links (only the method differs)?')
  assert.equal(ofCode(r, 'route_unlisted')[0].file, 'redirect_service.py')
  assert.ok(ofCode(r, 'route_unlisted')[0].line > 0)
  r = await run({ 'redirect_service.py': SERVER_REDIRECT.replace('"/links/{code}"', '"/links/{id}"') })
  assert.match(ofCode(r, 'route_unlisted')[0].message, /GET \/links\/\{id\} is not an endpoint of this problem; did you mean GET \/links\/\{code\} \(a path parameter has another name\)\?/)
  assert.match(ofCode(r, 'contract_missing')[0].message, /^GET \/links\/\{code\} is not served by any file/)
  r = await run({ 'redirect_service.py': SERVER_REDIRECT.replace('"/links/{code}"', '"/somewhere/else"') })
  assert.match(ofCode(r, 'route_unlisted')[0].message, /is not an endpoint of this problem \(it has GET \/links\/\{code\}, POST \/links\)/)
})

// Intent: a problem that lists no routes keeps today's messages; a decorator there is the "does not list" error
test('compile error: a route decorator in a problem that lists no routes', async () => {
  const r = await run(serverFiles, (j) => j.functions.forEach((f) => delete f.http))
  assert.ok(ofCode(r, 'route_unlisted').some((e) => /^POST \/links is not an endpoint of this problem \(this problem lists no routes/.test(e.message)))
  const plain = await run({ 'redirect_service.py': REDIRECT.replace('def open_link', 'def open_it') }, (j) => j.functions.forEach((f) => delete f.http))
  assert.match(ofCode(plain, 'contract_missing')[0].message, /^open_link is not defined in any service file \(the problem needs it: open_link\(code: str\) -> Link\)$/, 'today\'s message')
})

// Intent: the parameters are the problem's names in any order, and nothing else
test('compile error: wrong parameters under a route, and any order is fine', async () => {
  let r = await run({ 'link_service.py': SERVER_LINKS.replace('(idempotency_key, expires_in_s, alias, url)', '(idempotency_key, expires_in_s, alias)') })
  const e = ofCode(r, 'contract_signature')[0]
  assert.equal(e.file, 'link_service.py')
  assert.match(e.message, /^POST \/links \(create_link\) must take \(url, alias, expires_in_s, idempotency_key\), in any order, make_short_link takes \(idempotency_key, expires_in_s, alias\)$/)
  r = await run({ 'link_service.py': SERVER_LINKS.replace('(idempotency_key, expires_in_s, alias, url)', '(idempotency_key, expires_in_s, alias, url, extra=1)') })
  assert.equal(ofCode(r, 'contract_signature').length, 1, 'an extra parameter is a different signature')
  r = await run({ 'link_service.py': SERVER_LINKS.replace('(idempotency_key, expires_in_s, alias, url)', '(url, alias, expires_in_s, idempotency_key)') })
  assert.equal(r.verdict, 'Accepted')
})

// Intent: the path is compared before anything runs, so it must be a literal
test('compile error: a route path that is not a literal string', async () => {
  const r = await run({ 'link_service.py': SERVER_LINKS.replace('@app.post("/links")', 'PATH = "/links"\n@app.post(PATH)') })
  const e = ofCode(r, 'route_path')[0]
  assert.equal(r.verdict, 'Compile Error')
  assert.equal(e.file, 'link_service.py')
  assert.match(e.message, /the path of @app.post\(\.\.\.\) must be a literal string/)
  assert.ok(e.line > 0)
})

// Intent: only a function at the top of the file serves a route (a nested function, a method or a class is not one)
test('compile error: a route decorator on something that is not a top-level function', async () => {
  const nested = await run({ 'link_service.py': SERVER_LINKS + '\n\ndef helper():\n    @app.get("/links/{code}")\n    def inner(code):\n        return None\n    return inner\n' })
  assert.match(ofCode(nested, 'route_scope')[0].message, /must be on a function defined at the top of the file, not inside a class, another function or an if/)
  const method = await run({ 'link_service.py': SERVER_LINKS + '\n\nclass Handlers:\n    @app.get("/links/{code}")\n    def one(self, code):\n        return None\n' })
  assert.equal(ofCode(method, 'route_scope').length, 1)
  const klass = await run({ 'link_service.py': SERVER_LINKS + '\n\n@app.get("/links/{code}")\nclass Handler:\n    pass\n' })
  assert.match(ofCode(klass, 'route_scope')[0].message, /not on a class/)
  const branch = await run({ 'link_service.py': SERVER_LINKS + '\n\nif True:\n    @app.get("/links/{code}")\n    def maybe(code):\n        return None\n' })
  assert.equal(ofCode(branch, 'route_scope').length, 1)
  assert.ok(ofCode(nested, 'route_scope')[0].line > 0)
})

// Intent: the servers here are not async; the message says what to write instead
test('compile error: an async def under a route says to use a plain def', async () => {
  const r = await run({ 'link_service.py': SERVER_LINKS.replace('def make_short_link', 'async def make_short_link') })
  const e = ofCode(r, 'route_async')[0]
  assert.match(e.message, /must be on a plain def, not an async def \(use def/)
  assert.equal(e.file, 'link_service.py')
  assert.equal(r.verdict, 'Compile Error')
})

// Intent: the message of an endpoint nobody serves names the method and path, and the signature, so the reader knows what to write
test('compile error: an endpoint no file serves', async () => {
  let r = await run({ 'link_service.py': LINKS.replace('def create_link', 'def make_it') })
  assert.match(ofCode(r, 'contract_missing')[0].message, /^POST \/links is not served by any file \(the problem needs it: create_link\(url: str, alias: str, expires_in_s: int, idempotency_key: str\) -> Link; write it as @app.post\("\/links"\) above a def\)$/)
  r = await run({ 'link_service.py': LINKS.replace('def create_link', '@app.get("/x")\ndef make_it').replace('import db', 'import app, db') })
  assert.equal(ofCode(r, 'contract_missing').length, 1)
})

// Intent: a local name `app` that is not the SDK's is no route decorator
test('a name app that the file made itself is not the SDK app', async () => {
  const r = await run({ 'link_service.py': 'class _A:\n    def post(self, p):\n        return lambda f: f\napp = _A()\n' + LINKS.replace('def create_link', '@app.post("/other")\ndef create_link') })
  assert.equal(ofCode(r, 'route_unlisted').length, 0)
  assert.equal(r.verdict, 'Accepted')
})

// ---- the status check ----

// Intent: an HTTPException with another status than the problem lists for the code is a Wrong Answer that says both statuses
test('wrong status: the code is right and the status is not, Wrong Answer with both statuses', async () => {
  const r = await run({ 'link_service.py': SERVER_LINKS.replace('HTTPException(409, "alias_taken")', 'HTTPException(400, "alias_taken")') })
  assert.equal(r.verdict, 'Wrong Answer')
  assert.match(r.message, /create_link \(POST \/links\) must answer "alias_taken" with status 409, but your code raised HTTPException\(400, "alias_taken"\)/)
  const failure = r.results.find((x) => x.status === 'failed').failure
  assert.deepEqual(failure.expected, { error: 'alias_taken', status: 409 })
  assert.deepEqual(failure.got, { error: 'alias_taken', status: 400 })
})

// Intent: a UserError has no status, so it passes as it always did, also from a function served by a route
test('a UserError from a routed function passes the status check', async () => {
  const r = await run({ 'redirect_service.py': SERVER_REDIRECT.replace('HTTPException(404, "not_found")', 'UserError("not_found")').replace('app, HTTPException', 'app, HTTPException, UserError') })
  assert.equal(r.verdict, 'Accepted', r.message)
})

// Intent: a status given to an error the test expects from a function without `http` is not checked
test('a function without http is not status checked', async () => {
  const r = await run({ 'link_service.py': LINKS.replace('UserError("alias_taken")', 'HTTPException(500, "alias_taken")').replace('UserError', 'UserError, HTTPException') }, (j) => j.functions.forEach((f) => delete f.http))
  assert.equal(r.verdict, 'Accepted', r.message)
})

// ---- the judge file ----

// Intent: the judge file's http is checked where judge files are validated: the shape, the path's names, two functions never on one route, every expected error listed
test('validation of http in a judge file', () => {
  const problems = (edit) => {
    const j = judgeFile()
    edit(j)
    return validateJudge(j, 'url-shortener.json').join('\n')
  }
  const open = (j) => j.functions.find((f) => f.name === 'open_link')
  const create = (j) => j.functions.find((f) => f.name === 'create_link')
  assert.deepEqual(validateJudge(judgeFile(), 'url-shortener.json'), [])
  assert.match(problems((j) => { open(j).http.method = 'FETCH' }), /http\.method must be one of GET, POST, PUT, PATCH, DELETE/)
  assert.match(problems((j) => { open(j).http.path = 'links' }), /http\.path must be a path that starts with "\/"/)
  assert.match(problems((j) => { open(j).http.path = '/links/{id}' }), /has \{id\}, which is not a parameter of open_link/)
  assert.match(problems((j) => { open(j).http = { ...create(j).http } }), /POST \/links is also the endpoint of open_link/)
  assert.match(problems((j) => { open(j).http.errors = [{ code: 'not_found', status: 404 }] }), /expects the error "gone" from open_link, which functions\[\]\.http\.errors of open_link does not list/)
  assert.match(problems((j) => { open(j).http.errors[0].status = 200 }), /errors\[0\]\.status must be a whole number from 400 to 599/)
  assert.match(problems((j) => { open(j).http.status = 301 }), /http\.status must be a whole number from 200 to 299/)
  assert.match(problems((j) => { open(j).http.verb = 'GET' }), /http\.verb is not a known field/)
})

// ---- call() between servers ----

const CALLEE = 'from katta import app, HTTPException\n\n@app.get("/x/{item}")\ndef lookup(item):\n    if item == "none":\n        raise HTTPException(404, "missing")\n    return {"item": item}\n'
const parts = [{ name: 'caller', kind: 'service' }, { name: 'callee', kind: 'service' }]

// Intent: the callee's HTTPException reaches the caller the way a UserError does: catchable as either, with its status and code, and uncaught it is the test's {error}
test('call(): an HTTPException raised by the called server reaches the caller, caught or not', async () => {
  const caller = [
    'from katta import call, UserError, HTTPException',
    'def as_http(item):',
    '    try:',
    '        return call("callee", "lookup", item)',
    '    except HTTPException as e:',
    '        return {"status": e.status_code, "detail": e.detail, "code": e.code}',
    'def as_user(item):',
    '    try:',
    '        return call("callee", "lookup", item)',
    '    except UserError as e:',
    '        return {"code": e.code, "is_http": isinstance(e, HTTPException)}',
    'def pass_through(item):',
    '    return call("callee", "lookup", item)',
    ''
  ].join('\n')
  const steps = [
    { call: 'as_http', args: ['none'] }, { expect: { status: 404, detail: 'missing', code: 'missing' } },
    { call: 'as_user', args: ['none'] }, { expect: { code: 'missing', is_http: true } },
    { call: 'pass_through', args: ['fine'] }, { expect: { item: 'fine' } },
    { call: 'pass_through', args: ['none'] }, { expect: { error: 'missing' } }
  ]
  const r = await runJudge({ files: { 'caller.py': caller, 'callee.py': CALLEE }, parts, scenarios: [{ id: 's', steps }] })
  assert.equal(r.stage, 'scenarios', JSON.stringify(r.errors))
  const sc = r.scenarios[0]
  assert.equal(sc.status, 'completed', JSON.stringify(sc.error || sc.steps.find((s) => !s.ok)))
})

// Intent: a server found by its route is also called by its contract name through call(), the arguments by parameter name whatever their order
test('call(): a function served by a route is called by the contract name, its arguments by name', async () => {
  const files = { ...url.files(serverFiles).files, 'gateway.py': 'from katta import call\n\ndef both(code):\n    return call("redirect_service", "open_link", code)\n' }
  const r = await runDesign({ judge: judgeFile(), canvas: url.canvas(), files: { language: 'python', files, notes: {} }, lookup: url.lookup })
  // the extra file is not on the canvas: it is only a hint, the design is judged as before
  assert.equal(r.verdict, 'Accepted', r.message || JSON.stringify(r.errors))
})
