// tests: the front door (plan phase L6 part 1, 23-LLD-JUDGE-PLAN.md section 5, 21-JUDGE-REWRITE.md section 5,
// 24-FORMATS.md section 14): main.py built from problem.yaml and the canvas, a request through main.py into the parts,
// the reader's handlers loaded one module instance per copy with FastAPI's typed parameters and 422s, "Send a request"
// keeping its data, and same seed -> same traces. The URL shortener's calibration designs are read, never changed.
const { test, before } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const YAML = require('yaml')
const { getPythonRuntime, loadLatencyTable, sqlPart } = require('./judge2LldKit')
const { yamlConfig } = require('../judge2/lld/load/workspace')

before(async () => { await getPythonRuntime() })

// Why the real description and designs: L6's "done when" is the URL shortener answering through main.py; the engine
// reads them as data only, so these tests also prove nothing in the code knows the problem.
const ROOT = path.join(__dirname, '../../content/problems2/url-shortener')
const PROBLEM = YAML.parse(fs.readFileSync(path.join(ROOT, 'problem.yaml'), 'utf8'))
const LATENCY = loadLatencyTable()
// Why the arrows straight to the server: the brief's small canvas (server x2 + SQL), each caller connected to it.
const FRONTDOOR = { endpoints: PROBLEM.endpoints, callers: { customer: { enter: 'link_server' }, marketing: { enter: 'link_server' } }, caller_names: PROBLEM.callers }

// Why a helper per design: a design is its folder's files; the canvas is the same small one for all of them.
function design(name, extraParts = []) {
  const dir = path.join(ROOT, 'lld/designs', name)
  const files = { 'link_server.py': fs.readFileSync(path.join(dir, 'link_server.py'), 'utf8') }
  const parts = [{ name: 'link_server', kind: 'server', copies: 2, file: 'link_server.py' }, ...extraParts]
  const sql = path.join(dir, 'links_db.sql')
  if (fs.existsSync(sql)) parts.push(sqlPart('links_db', fs.readFileSync(sql, 'utf8')))
  return { files, parts }
}

// Why one wrapper: every test runs a list of calls in one fresh world, as a test of the judge will.
async function run({ files, parts, calls, frontdoor = FRONTDOOR, seed = 1 }) {
  const runtime = await getPythonRuntime()
  return runtime.runInWorld({ seed, files, parts, latency: LATENCY, calls, frontdoor })
}

const send = (method, p, extra = {}) => ({ send: { method, path: p, ...extra } })
const create = (body) => send('POST', '/links', { body })
const hops = (t) => t.hops.map((h) => `${h.part}#${h.copy}`)
const yamlPart = (kind, name, text, extra = {}) => {
  const { data, lines, errors } = yamlConfig(`${name}.yaml`, text)
  if (errors.length) throw new Error(errors[0].message)
  return { name, kind, file: `${name}.yaml`, config: data, lines, ...extra }
}

// Why: D6, D7 and 24 14.3, main.py is generated from the description (routes, types, the body model) and the canvas
// (where each caller enters), and a caller with no arrow cannot be served.
test('main.py: built from the description and the caller arrows, read-only text', async () => {
  const runtime = await getPythonRuntime()
  const out = runtime.mainPy({ ...FRONTDOOR, callers: { customer: { enter: 'lb' }, marketing: { enter: 'lb' } } })
  assert.strictEqual(out.ok, true)
  for (const line of [
    'from katta import app, enter, BaseModel',
    '@app.get("/links/{code}", status_code=200)',
    "# called by: Customer's phone",
    'def open_link(code: str):',
    '    return enter("lb", "GET", f"/links/{code}")',
    'class CreateLink(BaseModel):',
    '    url: str',
    '    alias: str | None = None',
    '    expires_in_days: int | None = None',
    '@app.post("/links", status_code=201)',
    'def create_link(body: CreateLink):',
  ]) assert.ok(out.text.includes(line), `main.py lacks: ${line}\n${out.text}`)
  const missing = runtime.mainPy({ ...FRONTDOOR, callers: { customer: { enter: 'lb' } } })
  assert.strictEqual(missing.ok, false)
  assert.match(missing.error.message, /caller 'marketing' has no arrow into your design; draw one from Marketing tool/)
})

// Why: plan section 4's walk-through, steps 1 to 5: a create runs the reader's handler and the SQL part on copy 1,
// the open alternates to copy 2 and still finds the link because it is in the database.
test('URL shortener: a created link opens through main.py, from the other copy', async () => {
  const d = design('correct/sql-unique-catch')
  const r = await run({ ...d, calls: [create({ url: 'https://ubereats.example/offers/flash-sale' })] })
  assert.strictEqual(r.ok, true, JSON.stringify(r.violations))
  const made = r.traces[0]
  assert.strictEqual(made.response.status_code, 201)
  const code = made.response.body.code
  assert.match(code, /^[A-Za-z0-9]{7}$/)
  const r2 = await run({ ...d, calls: [create({ url: 'https://ubereats.example/offers/flash-sale' }), send('GET', `/links/${code}`)] })
  const [c, o] = r2.traces
  assert.deepStrictEqual(o.response.body, { code, url: 'https://ubereats.example/offers/flash-sale' })
  assert.deepStrictEqual(hops(c), ['main.py#1', 'link_server#1', 'links_db#1'])
  assert.deepStrictEqual(hops(o), ['main.py#1', 'link_server#2', 'links_db#1'])
  assert.deepStrictEqual(c.hops[0].detail, { endpoint: 'POST /links', caller: 'marketing', entry: 'link_server', status: 201 })
  assert.match(o.hops[2].detail.plan[0].detail, /SEARCH links USING INDEX/)
  // Why the reader's lines: the trace records the handler's own lines that ran (plan section 3, Trace)
  assert.ok(o.lines.some(([f]) => f === 'link_server.py'))
})

// Why: the description's errors (404 not_found, 409 alias_taken) come from the reader's handler, while a body with a
// missing field is FastAPI's 422 from main.py, before any reader code runs (plan section 4, step 1).
test('URL shortener: 404, 409, and 422 for a missing body field before the handler runs', async () => {
  const r = await run({
    ...design('correct/sql-unique-catch'),
    calls: [
      send('GET', '/links/zzzz99'),
      create({ url: 'https://ubereats.example/offers/diwali', alias: 'diwali' }),
      create({ url: 'https://ubereats.example/offers/other', alias: 'diwali' }),
      create({ alias: 'abcd' }),
      send('POST', '/links', { raw: '{"url": ' }),
      send('DELETE', '/links/abcd'),
      send('GET', '/nowhere'),
    ],
  })
  const [nf, ok, taken, missing, broken, wrongMethod, unknown] = r.traces
  assert.deepStrictEqual([nf.response.status_code, nf.response.body], [404, { error: 'not_found' }])
  assert.strictEqual(ok.response.status_code, 201)
  assert.deepStrictEqual([taken.response.status_code, taken.response.body], [409, { error: 'alias_taken' }])
  assert.deepStrictEqual(missing.response, {
    status_code: 422,
    headers: { 'content-type': 'application/json' },
    body: { detail: [{ type: 'missing', loc: ['body', 'url'], msg: 'Field required', input: { alias: 'abcd' } }] },
  })
  assert.deepStrictEqual(hops(missing), ['main.py#1'])
  assert.strictEqual(broken.response.body.detail[0].type, 'json_invalid')
  assert.deepStrictEqual([wrongMethod.response.status_code, wrongMethod.response.headers.allow], [405, 'GET'])
  assert.deepStrictEqual([unknown.response.status_code, unknown.response.body], [404, { error: 'not_found' }])
})

// Why: 21 section 7.2 step 4, copies are called in turn so data kept in a server's memory is caught; each copy has
// its own import of the file (one module instance per copy), and a restart starts that copy's memory empty.
test('module memory is per copy: the in-memory design loses its link on the other copy and after a restart', async () => {
  const restart = { actions: [{ part: 'link_server', action: 'restart', args: { copy: 1 } }] }
  const r = await run({
    ...design('wrong/in-memory-links'),
    calls: [
      create({ url: 'https://ubereats.example/offers/x', alias: 'promo1' }),
      send('GET', '/links/promo1'),
      send('GET', '/links/promo1'),
      restart,
      send('GET', '/links/promo1'),
      send('GET', '/links/promo1'),
    ],
  })
  assert.strictEqual(r.ok, true, JSON.stringify(r.violations))
  assert.deepStrictEqual(r.traces.map((t) => [t.hops[1].copy, t.response.status_code]), [[1, 201], [2, 404], [1, 200], [2, 404], [1, 404]])
})

// Why: plan section 8 rule 3 and L6's "done when": the same seed gives identical traces (codes, times, hops, lines),
// and another seed picks another code, so the equality is not an accident of a constant.
test('determinism: the same seed twice gives identical traces; another seed another code', async () => {
  const d = design('correct/sql-unique-catch')
  const calls = [create({ url: 'https://ubereats.example/offers/a' }), send('GET', '/links/zzzz99'),
    create({ url: 'https://ubereats.example/offers/b', alias: 'sale', expires_in_days: 1 }), { advance_ms: 90000000 }, send('GET', '/links/sale')]
  const a = await run({ ...d, calls })
  const b = await run({ ...d, calls })
  assert.deepStrictEqual(a.traces, b.traces)
  assert.strictEqual(a.traces[3].response.status_code, 410)
  const c = await run({ ...d, calls, seed: 2 })
  assert.notStrictEqual(c.traces[0].response.body.code, a.traces[0].response.body.code)
})

// Why: a reader's file that fails while it is imported (its top-level code) must be reported with its file and line
// when the world is built, and nothing runs (a Runtime Error at load, not a crash of the judge).
test('a module that raises at import is reported with its file and line', async () => {
  const code = 'from katta import APIRouter\nrouter = APIRouter()\nLIMITS = {"a": 1}\nDEFAULT = LIMITS["b"]\n'
  const r = await run({ files: { 'link_server.py': code }, parts: [{ name: 'link_server', kind: 'server' }], calls: [send('GET', '/links/abcd')] })
  assert.strictEqual(r.ok, false)
  assert.deepStrictEqual(r.violations, [{ file: 'link_server.py', line: 4, column: 0, rule: 'import', message: "KeyError: 'b'" }])
  assert.deepStrictEqual(r.traces, [])
  // Why also a refused type hint: a handler the subset cannot serve is refused at its own def line.
  const bad = 'from katta import APIRouter\nrouter = APIRouter()\n\n@router.get("/links/{code}")\ndef open_link(code: set):\n    return {}\n'
  const r2 = await run({ files: { 'link_server.py': bad }, parts: [{ name: 'link_server', kind: 'server' }], calls: [] })
  assert.strictEqual(r2.violations[0].line, 4)
  assert.match(r2.violations[0].message, /type hint set is not available/)
})

// A small description of its own (test data, not a problem): one endpoint per FastAPI rule the handlers follow.
const ITEMS = [
  { title: 'Get an item', method: 'GET', path: '/items/{item_id}', called_by: ['app'], request: { path_params: { item_id: { type: 'string' } } }, response: { status: 200 } },
  { title: 'Search', method: 'GET', path: '/search', called_by: ['app'], request: {}, response: { status: 200 } },
  { title: 'Go', method: 'GET', path: '/go/{code}', called_by: ['app'], request: { path_params: { code: { type: 'string' } } }, response: { status: 302 } },
  { title: 'Make a user', method: 'POST', path: '/users', called_by: ['app'], request: { body: { type: 'object', fields: { name: { type: 'string' }, age: { type: 'integer', optional: true } } } }, response: { status: 201 } },
  { title: 'Boom', method: 'GET', path: '/boom', called_by: ['app'], request: {}, response: { status: 200 } },
  { title: 'Teapot', method: 'GET', path: '/teapot', called_by: ['app'], request: {}, response: { status: 200 } },
]
const APP = `from katta import APIRouter, BaseModel, Field, HTTPException, RedirectResponse, Response

router = APIRouter()


class NewUser(BaseModel):
    name: str = Field(min_length=2)
    age: int | None = None


class UserOut(BaseModel):
    name: str
    age: int | None = None


@router.get("/items/{item_id}")
def get_item(item_id: int, verbose: bool = False):
    return {"id": item_id, "verbose": verbose}


@router.get("/search")
def search(q: str, page: int = 1):
    return {"q": q, "page": page}


@router.get("/go/{code}")
def go(code: str):
    return RedirectResponse(f"https://example.test/{code}", status_code=302)


@router.post("/users", status_code=201, response_model=UserOut)
def make_user(body: NewUser, response: Response):
    response.headers["X-Made"] = "yes"
    return {"name": body.name, "age": body.age, "secret": "kept inside"}


@router.get("/boom")
def boom():
    table = {}
    return table["missing"]


@router.get("/teapot")
def teapot():
    raise HTTPException(418, detail="short and stout")
`

// Why: 24 14.2's subset as the reader's handler sees it: path and query values parsed from their type hints (422
// int_parsing / missing with FastAPI's loc), a bool query word, a Response parameter's headers, a redirect, the
// response_model dropping a field, a Field constraint, HTTPException's {"detail": ...}, and a 500 whose trace names
// the reader's own line.
test('handlers: typed parameters, 422s from the handler, Response headers, redirect, response_model, 500 with the line', async () => {
  const r = await run({
    files: { 'app_server.py': APP },
    parts: [{ name: 'app_server', kind: 'server' }],
    frontdoor: { endpoints: ITEMS, callers: { app: 'app_server' } },
    calls: [send('GET', '/items/abc'), send('GET', '/items/7?verbose=yes'), send('GET', '/search'), send('GET', '/search', { query: { q: 'tea', page: '2' } }),
      send('GET', '/go/abc'), send('POST', '/users', { body: { name: 'Asha', age: 30 } }), send('POST', '/users', { body: { name: 'A' } }),
      send('POST', '/users', { body: { name: 'Ravi', age: 'old' } }), send('GET', '/boom'), send('GET', '/teapot')],
  })
  assert.strictEqual(r.ok, true, JSON.stringify(r.violations))
  const [badId, item, noQ, found, go, made, short, badAge, boom, teapot] = r.traces.map((t) => t.response)
  assert.deepStrictEqual([badId.status_code, badId.body], [422, { detail: [{ type: 'int_parsing', loc: ['path', 'item_id'], msg: 'Input should be a valid integer, unable to parse string as an integer', input: 'abc' }] }])
  assert.deepStrictEqual(item.body, { id: 7, verbose: true })
  assert.deepStrictEqual(noQ.body, { detail: [{ type: 'missing', loc: ['query', 'q'], msg: 'Field required', input: null }] })
  assert.deepStrictEqual(found.body, { q: 'tea', page: 2 })
  assert.deepStrictEqual([go.status_code, go.headers.location], [302, 'https://example.test/abc'])
  assert.deepStrictEqual([made.status_code, made.body, made.headers['x-made']], [201, { name: 'Asha', age: 30 }, 'yes'])
  assert.deepStrictEqual(short.body.detail[0], { type: 'string_too_short', loc: ['body', 'name'], msg: 'String should have at least 2 characters', input: 'A', ctx: { min_length: 2 } })
  // Why main.py refuses this one, not the handler: the description says age is an integer (types only, 24 14.3)
  assert.deepStrictEqual([badAge.status_code, badAge.body.detail[0].type, r.traces[7].hops.length], [422, 'int_parsing', 1])
  assert.deepStrictEqual([boom.status_code, boom.body], [500, { error: 'internal' }])
  assert.deepStrictEqual(r.traces[8].error, { kind: 'KeyError', message: "'missing'", file: 'app_server.py', line: 40 })
  assert.deepStrictEqual(r.traces[8].hops[1].detail.error.line, 40)
  assert.deepStrictEqual([teapot.status_code, teapot.body], [418, { detail: 'short and stout' }])
})

// Why: D8, "Send a request" keeps the data between sends until Reset data, and a changed design is a new world.
test('Send a request: data kept between sends, Reset data clears it, a changed file rebuilds', async () => {
  const runtime = await getPythonRuntime()
  const d = design('correct/sql-unique-catch')
  const setup = { seed: 1, ...d, latency: LATENCY, frontdoor: FRONTDOOR, session: 'panel-test' }
  const one = runtime.sendRequest({ ...setup, reset: true, send: { method: 'POST', path: '/links', body: { url: 'https://ubereats.example/o', alias: 'keep1' } } })
  assert.deepStrictEqual([one.ok, one.rebuilt, one.trace.response.status_code], [true, true, 201])
  assert.ok(one.main_py.startsWith('# main.py: the front door of your system. Read-only.'))
  const two = runtime.sendRequest({ ...setup, send: { method: 'GET', path: '/links/keep1' } })
  assert.deepStrictEqual([two.rebuilt, two.trace.response.status_code, two.trace.request_id], [false, 200, 'r2'])
  const reset = runtime.sendRequest({ ...setup, reset: true, send: { method: 'GET', path: '/links/keep1' } })
  assert.deepStrictEqual([reset.rebuilt, reset.trace.response.status_code], [true, 404])
  const edited = { ...d.files, 'link_server.py': d.files['link_server.py'] + '\n# an edit\n' }
  const changed = runtime.sendRequest({ ...setup, files: edited, send: { method: 'GET', path: '/links/keep1' } })
  assert.strictEqual(changed.rebuilt, true)
})

// Why: plan section 4, the request enters where the caller's arrow points and the configuration files route it: a
// DNS zone answers the caller's name, the load balancer adds X-Forwarded-For and alternates copies, and every hop
// shows its own copy (the balancer itself is copy 1, the server the copy that ran).
test('a DNS zone and a load balancer in front: the path, X-Forwarded-For, and each hop\'s copy', async () => {
  const lb = yamlPart('load-balancer', 'lb', 'load_balancer:\n  rules:\n    - match: { path: "/links*" }\n      forward_to: link_server\n  target_groups:\n    link_server: {}\n')
  const dns = yamlPart('dns', 'dns', 'dns:\n  zone: example.test\n  records:\n    - { name: api, type: ALIAS, target: lb }\n')
  const echo = 'from katta import APIRouter, Request\nrouter = APIRouter()\n\n@router.get("/links/{code}")\ndef open_link(code: str, request: Request):\n    return {"code": code, "url": request.headers.get("x-forwarded-for")}\n'
  const r = await run({
    files: { 'link_server.py': echo },
    parts: [{ name: 'link_server', kind: 'server' }, lb, dns],
    frontdoor: { ...FRONTDOOR, callers: { customer: { enter: 'dns', host: 'api' }, marketing: 'lb' } },
    calls: [send('GET', '/links/abcd', { client_ip: '203.0.113.7' }), send('GET', '/links/abcd')],
  })
  assert.strictEqual(r.ok, true, JSON.stringify(r.violations))
  assert.deepStrictEqual(hops(r.traces[0]), ['main.py#1', 'dns#1', 'lb#1', 'link_server#1'])
  assert.deepStrictEqual(hops(r.traces[1]), ['main.py#1', 'dns#1', 'lb#1', 'link_server#2'])
  assert.strictEqual(r.traces[0].response.body.url, '203.0.113.7')
  assert.strictEqual(r.traces[1].hops[1].detail.cached, true)
})

// Why: the reader's own http client resolves a DNS name through the zone (24 19.4), then calls the part it answers.
test('http client: a DNS name resolves through the zone to the part it answers', async () => {
  const dns = yamlPart('dns', 'dns', 'dns:\n  zone: example.test\n  records:\n    - { name: users, type: ALIAS, target: user_server }\n')
  const front = 'from katta import APIRouter, http\nrouter = APIRouter()\n\n@router.get("/links/{code}")\ndef open_link(code: str):\n    r = http("users.example.test").get("/users/" + code)\n    return {"code": code, "url": r.json()["name"]}\n'
  const users = 'from katta import APIRouter\nrouter = APIRouter()\n\n@router.get("/users/{uid}")\ndef user(uid: str):\n    return {"name": "user " + uid}\n'
  const r = await run({
    files: { 'link_server.py': front, 'user_server.py': users },
    parts: [{ name: 'link_server', kind: 'server' }, { name: 'user_server', kind: 'server' }, dns],
    calls: [send('GET', '/links/abcd')],
  })
  assert.strictEqual(r.ok, true, JSON.stringify(r.violations))
  assert.deepStrictEqual(r.traces[0].response.body, { code: 'abcd', url: 'user abcd' })
  assert.deepStrictEqual(hops(r.traces[0]), ['main.py#1', 'link_server#1', 'dns#1', 'user_server#1'])
  assert.strictEqual(r.traces[0].hops[2].detail.target, 'user_server')
})

// Why: a function's file is Lambda's: `handler(event, context)` runs in an environment whose module memory lasts
// while it is warm (module-level code once per environment), and a worker's file must define `on_message(msg)`.
test('functions and workers: handler(event, context) per environment; a worker without on_message is refused', async () => {
  const fn = 'import json\nCOUNT = {"n": 0}\n\ndef handler(event, context):\n    COUNT["n"] += 1\n    return {"statusCode": 200, "body": json.dumps({"code": "f", "url": str(COUNT["n"])})}\n'
  const r = await run({
    files: { 'link_fn.py': fn },
    parts: [{ name: 'link_fn', kind: 'function' }],
    frontdoor: { ...FRONTDOOR, callers: { customer: 'link_fn', marketing: 'link_fn' } },
    calls: [send('GET', '/links/abcd'), send('GET', '/links/abcd')],
  })
  assert.strictEqual(r.ok, true, JSON.stringify(r.violations))
  assert.deepStrictEqual(r.traces.map((t) => t.response.body.url), ['1', '2'])
  const w = await run({ files: { 'mailer.py': 'X = 1\n' }, parts: [{ name: 'mailer', kind: 'worker' }], calls: [] })
  assert.match(w.violations[0].message, /mailer\.py has no function on_message\(msg\)/)
})

// ---- PR #167 review findings ----------------------------------------------------------------------------------------

// A one-endpoint description of its own for the handler-level checks below (test data, not a problem).
const THING = [{ title: 'Make a thing', method: 'POST', path: '/things', called_by: ['app'], request: {}, response: { status: 201 } }]
const thingWorld = (code, calls = []) => run({
  files: { 'thing_server.py': code },
  parts: [{ name: 'thing_server', kind: 'server' }],
  frontdoor: { endpoints: THING, callers: { app: 'thing_server' } },
  calls,
})

// Why: review finding 1, `from __future__ import annotations` makes every hint text; a nested model's field naming
// another model must resolve with the module's names (once, at load), so the body check, the reader's own
// `Model(...)` and model_dump work on a request instead of failing with a 500.
test('future annotations: a nested BaseModel body, Model(...) and model_dump work on a request', async () => {
  const code = `from __future__ import annotations
from katta import APIRouter, BaseModel
router = APIRouter()


class Tag(BaseModel):
    label: str


class Thing(BaseModel):
    name: str
    tag: Tag
    note: str | None = None


@router.post("/things", status_code=201)
def make(body: Thing):
    again = Thing(name=body.name, tag=Tag(label=body.tag.label.upper()))
    return again.model_dump()
`
  const r = await thingWorld(code, [send('POST', '/things', { body: { name: 'a', tag: { label: 'x' } } }),
    send('POST', '/things', { body: { name: 'a', tag: { label: 3 } } })])
  assert.strictEqual(r.ok, true, JSON.stringify(r.violations))
  const [made, bad] = r.traces.map((t) => t.response)
  assert.deepStrictEqual([made.status_code, made.body], [201, { name: 'a', tag: { label: 'X' }, note: null }])
  assert.deepStrictEqual([bad.status_code, bad.body.detail[0].loc], [422, ['body', 'tag', 'label']])
})

// Why: review finding 3, a text hint Python itself cannot build (`int[str]`) must be a reported part error naming the
// hint at the handler's line, never a TypeError out of the world's build.
test('future annotations: an unbuildable text hint is a part error naming the hint', async () => {
  for (const hint of ['int[str]', 'None[int]', 'List[int, str]', 'Optional[int, str]']) {
    const code = `from __future__ import annotations\nfrom katta import APIRouter\nrouter = APIRouter()\n\n@router.post("/things", status_code=201)\ndef make(q: ${hint}):\n    return {}\n`
    const r = await thingWorld(code)
    assert.strictEqual(r.ok, false, hint)
    assert.strictEqual(r.violations[0].line, 5, hint)
    assert.ok(r.violations[0].message.includes(`'${hint}'`), r.violations[0].message)
  }
})

// Why: review finding 2 (security), a parameter's default_factory is the reader's code: it must run inside the
// request's guard like the handler, so its error is a ReaderError with the reader's line in the trace.
test('a default_factory runs as the reader\'s code: its error names its own line', async () => {
  const code = `from katta import APIRouter, Field
router = APIRouter()


def first_page():
    return {}["no page"]


@router.post("/things", status_code=201)
def make(page: int = Field(default_factory=first_page)):
    return {"page": page}
`
  const r = await thingWorld(code, [send('POST', '/things')])
  assert.strictEqual(r.ok, true, JSON.stringify(r.violations))
  assert.strictEqual(r.traces[0].response.status_code, 500)
  assert.deepStrictEqual(r.traces[0].error, { kind: 'KeyError', message: "'no page'", file: 'thing_server.py', line: 6 })
})

// Why: review finding 4, a caller's arrow must end at a part that answers HTTP or at a DNS zone, and a zone that
// answers with a part that does not answer HTTP is the same mistake; both are found when the world is built.
test('front door: an entry that is no HTTP part, or a DNS answer naming one, is a frontdoor part error', async () => {
  const mq = yamlPart('queue', 'mq', 'queues:\n  jobs: {}\n')
  const r = await run({ files: { 'link_server.py': 'from katta import APIRouter\nrouter = APIRouter()\n' },
    parts: [{ name: 'link_server', kind: 'server' }, mq], frontdoor: { ...FRONTDOOR, callers: { customer: 'mq', marketing: 'link_server' } }, calls: [] })
  assert.strictEqual(r.ok, false)
  assert.deepStrictEqual([r.violations[0].file, r.violations[0].rule], ['main.py', 'frontdoor'])
  assert.match(r.violations[0].message, /enters at 'mq', a queue/)
  const dns = yamlPart('dns', 'dns', 'dns:\n  zone: example.test\n  records:\n    - { name: api, type: ALIAS, target: mq }\n')
  const r2 = await run({ files: { 'link_server.py': 'from katta import APIRouter\nrouter = APIRouter()\n' },
    parts: [{ name: 'link_server', kind: 'server' }, mq, dns], frontdoor: { ...FRONTDOOR, callers: { customer: { enter: 'dns', host: 'api' }, marketing: 'link_server' } }, calls: [] })
  assert.strictEqual(r2.ok, false)
  assert.match(r2.violations[0].message, /'dns' answers with 'mq', a queue/)
})

// Why: review finding 7, the race runner snapshots every copy's module table; only live copies' tables may be kept,
// or the list grows with every restart (and holds the throw-away import of a function's file).
test('reader tables: only live copies are kept, through restarts and the function build import', async () => {
  const rt = await getPythonRuntime()
  const out = rt.evalTrusted(`
import json
from katta.world import World
latency = json.loads(${JSON.stringify(JSON.stringify(LATENCY))})
files = {"srv.py": "from katta import APIRouter\\nrouter = APIRouter()\\n\\n@router.get('/x')\\ndef x():\\n    return {}\\n",
         "fn.py": "def handler(event, context):\\n    return {}\\n",
         "app.py": "from katta import http\\ndef hit():\\n    return http('srv').get('/x').status_code\\n"}
w = World(1, files, parts=[{"name": "srv", "kind": "server", "file": "srv.py"},
                           {"name": "fn", "kind": "function", "file": "fn.py"}], latency=latency)
start = len(w.reader_table_modules())
codes = []
for _ in range(3):
    w.perform("srv", "restart", {"copy": 1})
    codes += [w.request("app", "hit").response, w.request("app", "hit").response]
[w.part_errors, start, len(w.reader_table_modules()), codes]
`)
  assert.deepStrictEqual(out[0], [])
  // Why 1 then 2: the server's second copy imports on its first request (handlers.py CodeLoader.start), the first at
  // start; the function has no environment yet (its build import was thrown away)
  assert.deepStrictEqual([out[1], out[2]], [1, 2])
  assert.deepStrictEqual(out[3], [200, 200, 200, 200, 200, 200])
})

// Why: review finding 8, the session cap drops the least recently used world: a panel that keeps sending must keep
// its data while other sessions come and go.
test('Send a request: the session cap drops the least recently used session', async () => {
  const runtime = await getPythonRuntime()
  const d = design('correct/sql-unique-catch')
  const setup = { seed: 1, ...d, latency: LATENCY, frontdoor: FRONTDOOR, send: { method: 'GET', path: '/links/zz' } }
  const at = (session) => runtime.sendRequest({ ...setup, session }).rebuilt
  for (const s of ['lru-1', 'lru-2', 'lru-3', 'lru-4']) assert.strictEqual(at(s), true)
  assert.strictEqual(at('lru-1'), false)
  assert.strictEqual(at('lru-5'), true)
  // Why lru-1 is kept and lru-2 rebuilt: lru-1 was used after lru-2, so lru-2 was the one dropped
  assert.strictEqual(at('lru-1'), false)
  assert.strictEqual(at('lru-2'), true)
})

// Why every problem, compiled by Python itself: a description may name a value "from" or title an endpoint "Return",
// and the file the page shows as main.py was then not Python. Only the shown text changes; the route keeps the name
test('the main.py shown for every problem is valid Python', async () => {
  const fs = require('node:fs')
  const path = require('node:path')
  const YAML = require('yaml')
  const root = path.join(__dirname, '..', '..', 'content', 'problems2')
  const runtime = await getPythonRuntime()
  const shown = {}
  for (const slug of fs.readdirSync(root)) {
    const file = path.join(root, slug, 'problem.yaml')
    if (!fs.existsSync(file)) continue
    const { endpoints } = YAML.parse(fs.readFileSync(file, 'utf8'))
    // Why one part for every caller: which part a caller enters changes a name in the text, never its grammar
    const callers = Object.fromEntries(endpoints.flatMap((e) => e.called_by).map((id) => [id, { enter: 'app_server' }]))
    const out = runtime.mainPy({ endpoints, callers, caller_names: {} })
    assert.strictEqual(out.ok, true, `${slug}: ${out.error && out.error.message}`)
    shown[slug] = out.text
  }
  assert.match(shown['tinder-matching'], /from_: str = Field\(alias='from'\)/)
  // Why made up: no problem has these yet. A value named as a parameter of the file's own must not appear twice, and a
  // renamed value keeps its type, or the text would promise less than the route checks
  const text = { type: 'string' }
  const odd = {
    title: 'Return', method: 'POST', path: '/x/{class}', called_by: ['c'],
    request: { path_params: { class: text }, query: { from: { type: 'integer' }, request: text, body: text }, body: { type: 'object', fields: { from: text } } },
  }
  const made = runtime.mainPy({ endpoints: [odd], callers: { c: { enter: 'app_server' } }, caller_names: {} })
  assert.strictEqual(made.ok, true, made.error && made.error.message)
  assert.match(made.text, /from_: int = Query\(alias='from'\)/)
  shown.odd = made.text
  // Why one Python process for all: starting one per problem would take most of the test's time
  const compile = 'import json,sys\nbad=[]\nfor slug,text in json.load(sys.stdin).items():\n    try: compile(text,slug,"exec")\n    except SyntaxError as e: bad.append(f"{slug}:{e.lineno}: {e.msg}: {e.text}")\nprint("\\n".join(bad))'
  const bad = require('node:child_process').execFileSync('python3', ['-I', '-c', compile], { input: JSON.stringify(shown), encoding: 'utf8' })
  assert.strictEqual(bad.trim(), '')
})
