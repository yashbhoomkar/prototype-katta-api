// Tests of a part written as a folder (JUDGE.md 3.4): `link_server/routes.py` is the part link_server, its other files are helpers, one folder is one machine.
// They run real Python because the import rule is part of the sandbox and which file a name means is decided by the canvas and Python together.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')
const { loadArticles } = require('../services/articleStore')
const { loadProblems } = require('../services/problemStore')
const { loadJudges } = require('../services/judgeStore')
const { judge, getHost } = require('./judgeKit')
const { judgeDesign } = require('../judge/core/judge')
const { tryEndpoints } = require('../judge/core')
const { STUB_REDIRECT } = require('./endpointKit')
const { runDesign } = require('./calibration/kit')
const url = require('./calibration/urlShortener')

const contentRoot = path.join(__dirname, '..', '..', 'content')
const judgeStore = loadJudges(path.join(contentRoot, 'judges'), loadProblems(path.join(contentRoot, 'problems'), loadArticles(path.join(contentRoot, 'articles'))))
// a fresh copy of the real url-shortener judge file, so a test that edits it cannot change another's
const judgeFile = () => structuredClone(judgeStore.bySlug.get('url-shortener').data)

// ---- the url-shortener reference, rewritten as folders ----

// where each of the reference's four files goes when its part becomes a folder
const FLAT_TO_FOLDER = {
  'redirect_service.py': 'redirect_service/routes.py',
  'link_service.py': 'link_service/routes.py',
  'links_db.py': 'links_db/tables.py',
  'link_cache.py': 'link_cache/cache.py'
}

// the reference's canvas, every part pointing at its folder's entry file; `edit` changes it (a fresh copy every time)
const canvas = (edit) => {
  const c = url.canvas()
  for (const n of c.nodes) if (n.file) n.file = FLAT_TO_FOLDER[n.file]
  if (edit) edit(c)
  return c
}
// the canvas node with this id
const node = (c, id) => c.nodes.find((n) => n.id === id)

// the two servers written with routes (the way readers will write them in folders)
const ROUTES_REDIRECT = url.SOURCES['redirect_service.py']
  .replace('import db, cache, now, UserError', 'import db, cache, now, app, HTTPException')
  .replace('def open_link(code):', '@app.get("/links/{code}")\ndef fetch_target(code):')
  .replace('UserError("not_found")', 'HTTPException(404, "not_found")')
  .replace('UserError("gone")', 'HTTPException(410, "gone")')
const ROUTES_LINKS = url.SOURCES['link_service.py']
  .replace('import db, cache, new_id, now, UserError', 'import db, cache, new_id, now, app, HTTPException')
  .replace('def create_link(url, alias, expires_in_s, idempotency_key):', '@app.post("/links")\ndef make_short_link(idempotency_key, expires_in_s, alias, url):')
  .replaceAll('UserError("alias_taken")', 'HTTPException(409, "alias_taken")')
  .replaceAll('UserError("invalid_url")', 'HTTPException(400, "invalid_url")')

// the same two servers with their small functions moved into helper files, imported with one dot
const CODES = `from katta import new_id


def link_view(row):
    return {"code": row["code"], "url": row["url"]}


def free_code(links):
    # ids are random, so a code is checked against the table before it is used
    code = new_id()[3:11]
    while links.get(code) is not None:
        code = new_id()[3:11]
    return code
`
// a helper file of the redirect part: the expiry rule, moved out of routes.py
const EXPIRY = `from katta import now


def is_expired(row):
    return bool(row["expires_at"]) and now() >= row["expires_at"]
`
// the same server with its two small functions (the link's view and a free code) moved to codes.py
const cut = (text, from, to) => text.slice(0, text.indexOf(from)) + text.slice(text.indexOf(to))
const HELPER_LINKS = cut(cut(ROUTES_LINKS, 'def _link(row)', 'def _is_expired'), 'def _free_code', '@app.post("/links")')
  .replace('from katta import db, cache, new_id, now, app, HTTPException', 'from katta import db, cache, now, app, HTTPException\nfrom .codes import link_view, free_code')
  .replace(/\b_link\(/g, 'link_view(')
  .replace(/\b_free_code\(/g, 'free_code(')
const HELPER_REDIRECT = `from katta import db, cache, app, HTTPException, Unavailable, Timeout
from . import expiry


@app.get("/links/{code}")
def fetch_target(code):
    links = cache("link_cache")
    try:
        row = links.get(code)
    except (Unavailable, Timeout):
        row = None
    if row is None:
        row = db("links_db").Links.get(code)
        if row is None:
            raise HTTPException(404, "not_found")
        try:
            links.set(code, row)
        except (Unavailable, Timeout):
            pass
    if expiry.is_expired(row):
        raise HTTPException(410, "gone")
    return {"code": code, "url": row["url"]}
`

// the reference as folders; `more` adds or (null) removes files
const folderFiles = (more = {}, base = { 'redirect_service/routes.py': ROUTES_REDIRECT, 'link_service/routes.py': ROUTES_LINKS }) => {
  const files = { ...base, 'links_db/tables.py': url.SOURCES['links_db.py'], 'link_cache/cache.py': url.SOURCES['link_cache.py'], ...more }
  for (const [k, v] of Object.entries(files)) if (v === null) delete files[k]
  return { language: 'python', files, notes: {} }
}
// the whole design with its helper files, which most design tests start from
const withHelpers = (more = {}) =>
  folderFiles({ 'link_service/codes.py': CODES, 'redirect_service/expiry.py': EXPIRY, ...more }, { 'redirect_service/routes.py': HELPER_REDIRECT, 'link_service/routes.py': HELPER_LINKS })

// one design through the same function Submit uses
const run = (files, edit) => runDesign({ judge: judgeFile(), canvas: canvas(edit), files, lookup: url.lookup })
// the error codes of a result, to assert which rules fired
const codes = (r) => (r.errors || []).map((e) => e.code)
// the errors of one code
const ofCode = (r, code) => (r.errors || []).filter((e) => e.code === code)

// Intent: the point of the feature: the reference written as one folder per part, with routes, is Accepted on Submit, hidden and scale tests included
test('the reference written as folders (routes.py, tables.py, cache.py) is Accepted', async () => {
  const r = await run(folderFiles())
  assert.equal(r.verdict, 'Accepted', r.message || JSON.stringify(r.errors))
  assert.equal(r.hiddenPassed, true)
})

// Intent: helpers are the second half of the feature: small functions in their own files, imported with one dot, and a helper that uses the SDK as the part that imported it
test('the same design with helper files (from .codes import ..., from . import expiry) is Accepted', async () => {
  const r = await run(withHelpers())
  assert.equal(r.verdict, 'Accepted', r.message || JSON.stringify(r.errors))
  assert.equal(r.hiddenPassed, true)
})

// Intent: the old way keeps working in the same design: one part a folder, the others flat files, each judged as before
test('a design that mixes flat files and folders is Accepted', async () => {
  const flat = url.files().files
  const files = { language: 'python', files: { ...flat, 'redirect_service.py': undefined, 'redirect_service/routes.py': ROUTES_REDIRECT }, notes: {} }
  delete files.files['redirect_service.py']
  const r = await runDesign({ judge: judgeFile(), canvas: (() => { const c = url.canvas(); for (const id of ['r1', 'r2']) node(c, id).file = 'redirect_service/routes.py'; return c })(), files, lookup: url.lookup })
  assert.equal(r.verdict, 'Accepted', r.message || JSON.stringify(r.errors))
})

// Intent: a helper in a folder no part uses is ignored like an unused flat file: a hint, never a block, even when it could not be loaded
test('a file in a folder no part uses is a hint, and a bad one does not stop the design', async () => {
  const r = await run(folderFiles({ 'orphan/util.py': 'from .nowhere import x\n', 'orphan/routes.py': 'x = 1\n' }))
  assert.equal(r.verdict, 'Accepted', r.message || JSON.stringify(r.errors))
  assert.deepEqual(r.hints.filter((h) => h.code === 'unused_file').map((h) => h.file).sort(), ['orphan/routes.py', 'orphan/util.py'])
})

// ---- compile errors about the canvas ----

// Intent: one name is one thing: link_service.py and the folder link_service/ cannot both be parts
test('a flat file and a folder with the same name, both used by parts, is a Compile Error that says so', async () => {
  const r = await run(folderFiles({ 'link_service.py': ROUTES_LINKS }), (c) => {
    node(c, 'm1').file = 'link_service.py'
  })
  assert.equal(r.verdict, 'Compile Error')
  const e = ofCode(r, 'flat_and_folder')[0]
  assert.ok(e, JSON.stringify(r.errors))
  assert.match(e.message, /link_service\.py and the folder link_service\/ are both used by parts/)
})

// Intent: one folder is one machine, so two parts cannot disagree about which file is its entry
test('two parts using different entry files in one folder is a Compile Error that names both files', async () => {
  const r = await run(folderFiles({ 'link_service/other.py': ROUTES_LINKS }), (c) => {
    node(c, 'm2').file = 'link_service/other.py'
  })
  assert.equal(r.verdict, 'Compile Error')
  const e = ofCode(r, 'folder_entries')[0]
  assert.ok(e, JSON.stringify(r.errors))
  assert.match(e.message, /link_service\/routes\.py and link_service\/other\.py are both used as the entry file of the folder link_service\//)
})

// Intent: a store, cache, topic or schedule is one machine of its own; a folder shared with another part would make two machines of it
test('a cache sharing a folder with a server is a Compile Error', async () => {
  const r = await run(folderFiles({ 'link_service/cache.py': url.SOURCES['link_cache.py'], 'link_cache/cache.py': null }), (c) => {
    node(c, 'lc').file = 'link_service/cache.py'
  })
  assert.equal(r.verdict, 'Compile Error')
  const e = ofCode(r, 'folder_shared')[0]
  assert.ok(e, JSON.stringify(r.errors))
  assert.match(e.message, /the folder link_service\/ is used by a store, cache, topic or schedule together with another part/)
})

// Intent: compute parts may share a folder as they share a file today: the two copies of one server are two parts with one entry file, and that is not an error
test('two server parts sharing a folder and its entry file are two copies, not an error', async () => {
  const r = await run(folderFiles())
  assert.ok(!codes(r).includes('shared_file') && !codes(r).includes('folder_entries'), JSON.stringify(r.errors))
})

// ---- helpers: where things may be written ----

// Intent: JUDGE.md 3.4: endpoints, handlers, tables, Cache/Topic/Every lines and the contract's functions live in the entry file, and a helper that has one is told which file
test('a route, a table, a Cache, an @on handler or a contract function in a helper is a Compile Error naming the entry file', async () => {
  const cases = {
    route: 'from katta import app\n\n@app.get("/links/{code}")\ndef again(code):\n    return 1\n',
    table: 'from katta import Table, key\n\nclass Extra(Table):\n    id: str = key()\n',
    cache: 'from katta import Cache\n\nc = Cache(ttl_seconds=60, eviction="lru", max_items=10)\n',
    on: 'from katta import on\n\n@on("anything")\ndef got(m):\n    return 1\n',
    contract: 'def open_link(code):\n    return 1\n'
  }
  for (const [what, text] of Object.entries(cases)) {
    const r = await run(withHelpers({ 'redirect_service/extra.py': text }))
    assert.equal(r.verdict, 'Compile Error', what)
    const e = ofCode(r, 'helper_declares')[0]
    assert.ok(e, `${what}: ${JSON.stringify(r.errors)}`)
    assert.equal(e.file, 'redirect_service/extra.py', what)
    assert.match(e.message, /can only be written in the entry file redirect_service\/routes\.py/, what)
  }
})

// Intent: importing a function from a helper does not make it an endpoint of the entry file: the contract function is still missing
test('a contract function written in a helper and imported into the entry file does not serve the contract', async () => {
  const r = await run(folderFiles({ 'link_service/impl.py': 'def create_link(url, alias, expires_in_s, idempotency_key):\n    return {}\n', 'link_service/routes.py': 'from .impl import create_link\n' }))
  assert.equal(r.verdict, 'Compile Error')
  assert.ok(codes(r).includes('helper_declares') && codes(r).includes('contract_missing'), JSON.stringify(r.errors))
})

// ---- helpers and the wiring ----

// link_service has arrows to the database and the cache but none to redirect_service, so a call to it is the missing arrow
const CACHE_IN_HELPER = `from katta import call


def peek(code):
    return call("redirect_service", "open_link", code)
`
// Intent: JUDGE.md 5.2 for a helper: it runs as the part that imported it, so a call it makes needs that part's arrow, found before anything runs, at the helper's own line
test('a call to a part with no arrow, written in a helper, is a Wiring Error at the helper\'s file and line', async () => {
  const r = await run(withHelpers({ 'link_service/codes.py': `${CODES}\n${CACHE_IN_HELPER}` }))
  assert.equal(r.verdict, 'Wiring Error')
  const e = r.errors.find((x) => x.code === 'wiring_arrow')
  assert.ok(e, JSON.stringify(r.errors))
  assert.equal(e.file, 'link_service/codes.py')
  assert.equal(e.line, 19)
  assert.equal(e.arrow, 'link_service/routes.py -> redirect_service/routes.py')
  assert.match(e.message, /there is no arrow from the part running link_service\/routes\.py to the part running redirect_service\/routes\.py/)
})

// Intent: the same rule at run time, for a name that is only known then: the error names the helper's file and the line of the call in it
test('a call with a name built at run time, in a helper, breaks the wiring at run time and names the helper', async () => {
  const sneaky = CODES.replace('def free_code(links):', 'def free_code(links):\n    call("redirect_" + "service", "open_link", "x")').replace('from katta import new_id', 'from katta import new_id, call')
  const r = await run(withHelpers({ 'link_service/codes.py': sneaky }))
  assert.equal(r.verdict, 'Wiring Error', r.message)
  assert.equal(r.stage, 'wiring')
  const e = r.errors[0]
  assert.equal(e.file, 'link_service/codes.py')
  assert.equal(e.line, 9)
  assert.equal(e.arrow, 'link_service/routes.py -> redirect_service/routes.py')
})

// ---- the sandbox: helpers inside the restricted Python ----

// one service whose file is a folder entry, which the sandbox tests put helper files next to
const PARTS = [{ name: 'svc', kind: 'service', file: 'svc/routes.py' }]
const FILES = (routes, helpers = {}) => ({ 'svc/routes.py': routes, ...Object.fromEntries(Object.entries(helpers).map(([k, v]) => [`svc/${k}.py`, v])) })
const go = (routes, helpers, steps = [{ call: 't' }], extra = {}) => judge({ files: FILES(routes, helpers), parts: PARTS, scenarios: [{ id: 's', steps }], ...extra })

// what a route did: 'compile', 'load' (the loader refused it), 'step' (the call failed) or 'ok' (it worked, which fails the test)
const attempt = async (routes, helpers = {}, steps = [{ call: 't' }]) => {
  const r = await go(routes, helpers, steps)
  if (r.stage === 'compile') return { how: 'compile', message: r.errors[0].message, file: r.errors[0].file }
  const sc = r.scenarios[0]
  if (sc.status === 'setup_error') return { how: 'load', type: sc.error.type, message: sc.error.message }
  const bad = sc.steps.find((s) => !s.ok)
  return bad ? { how: 'step', type: bad.error.type, message: bad.error.message } : { how: 'ok', value: sc.steps[sc.steps.length - 1].value }
}

// a helper that keeps state in a module variable, to show whether two copies share it
const COUNTER = 'hits = []\n\n\ndef bump():\n    hits.append(1)\n    return len(hits)\n'

// Intent: JUDGE.md 3.4: each copy of a part loads its own helpers, so two copies never share a helper's state; a wrong design that keeps state in a helper cannot pass by the copies sharing it
test('two copies of a part do not share a helper\'s module state, and restart_services drops it', async () => {
  const r = await go('from .state import bump\n\n\ndef t():\n    return bump()\n', { state: COUNTER }, [{ call: 't' }, { call: 't' }, { call: 't' }, { call: 't' }, { fault: 'restart_services' }, { call: 't' }])
  // two copies, called round robin: calls 1 and 3 reach copy 0, 2 and 4 copy 1; each copy's own list reaches 2; after the restart both are fresh
  assert.deepEqual(r.scenarios[0].steps.map((s) => (s.ok ? s.value : null)), [1, 1, 2, 2, null, 1])
})

// Intent: the same through the other spelling, `from . import state`, which hands over the helper itself, not a name from it
test('the same holds for a helper imported as a module (from . import state)', async () => {
  const r = await go('from . import state\n\n\ndef t():\n    return state.bump()\n', { state: COUNTER }, [{ call: 't' }, { call: 't' }, { call: 't' }, { call: 't' }, { fault: 'restart_services' }, { call: 't' }])
  assert.deepEqual(r.scenarios[0].steps.map((s) => (s.ok ? s.value : null)), [1, 1, 2, 2, null, 1])
})

// Intent: every scenario starts from a fresh world, helpers included (JUDGE.md 5.3)
test('a helper\'s state does not carry over from one scenario to the next', async () => {
  const r = await judge({ files: FILES('from .state import bump\n\n\ndef t():\n    return bump()\n', { state: COUNTER }), parts: PARTS, scenarios: [{ id: 'a', steps: [{ call: 't' }, { call: 't' }, { call: 't' }] }, { id: 'b', steps: [{ call: 't' }] }] })
  assert.deepEqual(r.scenarios[0].steps.map((s) => s.value), [1, 1, 2])
  assert.deepEqual(r.scenarios[1].steps.map((s) => s.value), [1])
})

// Intent: a function the entry file imported from a helper is not a function of the part: the harness lists and calls only what the entry file defined
test('a function imported from a helper is not a function of the part', async () => {
  const r = await go('from .util import plain\n\n\ndef t():\n    return plain()\n', { util: 'def plain():\n    return 5\n' }, [{ call: 't' }, { call: 'plain' }])
  assert.equal(r.scenarios[0].steps[0].value, 5)
  assert.equal(r.scenarios[0].steps[1].ok, false)
  assert.match(r.scenarios[0].steps[1].error.message, /no service defines plain/)
})

// Intent: a helper's frames show in a traceback with the helper's own path, so a reader finds the line
test('an error raised in a helper names the helper\'s file and line', async () => {
  const r = await go('from .util import boom\n\n\ndef t():\n    return boom()\n', { util: 'def boom():\n    raise ValueError("x")\n' })
  const tb = r.scenarios[0].steps[0].error.traceback
  assert.deepEqual(tb.map((f) => `${f.file}:${f.line}`), ['svc/routes.py:5', 'svc/util.py:2'])
})

// Intent: the line budget, the log and the trace are the part's, whoever wrote the line
test('a helper\'s lines count toward the line budget, its log reaches the log and its SDK calls are the part\'s', async () => {
  const spin = 'def spin():\n    n = 0\n    for i in range(5000):\n        n += i\n    return n\n'
  const tle = await go('from .util import spin\n\n\ndef t():\n    return spin()\n', { util: spin }, [{ call: 't' }], { options: { linesPerScenario: 2000 } })
  assert.equal(tle.scenarios[0].status, 'tle')
  const said = await go('from .util import say\n\n\ndef t():\n    return say()\n', { util: 'from katta import log\n\n\ndef say():\n    log("from the helper")\n    print("printed")\n    return 1\n' })
  assert.deepEqual(said.scenarios[0].log, ['from the helper\n', 'printed\n'])
})

// Intent: the import rule's messages teach, and name the file that was looked for
test('a missing helper, another part, two dots and a circular import give plain errors', async () => {
  const missing = await attempt('from .nothing import x\n\n\ndef t():\n    return 1\n')
  assert.equal(missing.how, 'compile')
  assert.match(missing.message, /there is no file svc\/nothing\.py/)
  // a missing helper found only at run time (an import inside a function) says the same
  const late = await attempt('def t():\n    from .nothing import x\n    return 1\n')
  assert.match(late.message, /there is no file svc\/nothing\.py/)
  for (const text of ['from ..link_db import x\n', 'from .. import link_db\n', 'import link_db\n', 'from link_db import x\n']) {
    const r = await judge({ files: { ...FILES(`${text}\n\ndef t():\n    return 1\n`), 'link_db/tables.py': url.SOURCES['links_db.py'] }, parts: [...PARTS, { name: 'link_db', kind: 'store', store: 'sql-database', file: 'link_db/tables.py' }], scenarios: [{ id: 's', steps: [{ call: 't' }] }] })
    assert.equal(r.stage, 'compile', text)
    assert.equal(r.errors[0].message, 'svc cannot import link_db: parts talk over the network, not by import. Use db("link_db") to reach it (it needs an arrow from svc).', text)
  }
  const circ = await attempt('from .a import fa\n\n\ndef t():\n    return fa()\n', { a: 'from .b import fb\n\n\ndef fa():\n    return fb()\n', b: 'from .a import fa\n\n\ndef fb():\n    return 1\n' })
  assert.equal(circ.how, 'load')
  assert.match(circ.message, /^circular import: svc\/routes\.py imports svc\/a\.py imports svc\/b\.py imports svc\/a\.py$/)
  const self = await attempt('from . import routes\n\n\ndef t():\n    return 1\n')
  assert.equal(self.how, 'load')
  assert.match(self.message, /circular import: svc\/routes\.py is the entry file/)
})

// Intent: the refusal names the call that reaches a part of that kind, in the static check and at run time alike, and a part of a kind with no call of its own gets the general sentence
test('an import of another part says which call reaches it, by the part\'s kind (the static check; the import hook at run time uses the same function)', async () => {
  const kinds = [
    ['store', 'db("other")'],
    ['cache', 'cache("other")'],
    ['service', 'call("other", "function", ...)'],
    ['topic', 'publish("other", ...)']
  ]
  for (const [kind, reach] of kinds) {
    const parts = [...PARTS, { name: 'other', kind, ...(kind === 'store' && { store: 'sql-database' }), file: 'other.py' }]
    const want = `svc cannot import other: parts talk over the network, not by import. Use ${reach} to reach it (it needs an arrow from svc).`
    const files = { 'other.py': 'x = 1\n' }
    // found before anything runs
    const early = await judge({ files: { ...FILES('import other\n\n\ndef t():\n    return 1\n'), ...files }, parts, scenarios: [{ id: 's', steps: [{ call: 't' }] }] })
    assert.equal(early.errors[0].message, want, kind)
  }
  // a kind that has no call of its own (a schedule) keeps the general sentence
  const parts = [...PARTS, { name: 'other', kind: 'schedule', file: 'other.py' }]
  const r = await judge({ files: { ...FILES('import other\n\n\ndef t():\n    return 1\n'), 'other.py': 'x = 1\n' }, parts, scenarios: [{ id: 's', steps: [{ call: 't' }] }] })
  assert.equal(r.errors[0].message, 'svc cannot import from other. Draw an arrow and call it.')
})

// Intent: a flat file has no folder, so what it could not do before it still cannot, with the message it always had
test('a flat file keeps its refusals: relative imports and other parts are refused as before', async () => {
  const rel = await judge({ files: { 'svc.py': 'from .x import y\n\n\ndef t():\n    return 1\n', 'x.py': 'y = 1\n' }, parts: [{ name: 'svc', kind: 'service' }], scenarios: [{ id: 's', steps: [{ call: 't' }] }] })
  assert.equal(rel.errors[0].message, 'relative imports are not allowed')
  const other = await judge({ files: { 'svc.py': 'import link_db\n\n\ndef t():\n    return 1\n' }, parts: [{ name: 'svc', kind: 'service' }], scenarios: [{ id: 's', steps: [{ call: 't' }] }] })
  assert.equal(other.scenarios[0].status, 'setup_error')
  assert.match(other.scenarios[0].error.message, /^import of 'link_db' is not allowed; the allowed modules are /)
})

// ---- escape routes through helpers: each must be refused, none may reach the real module ----

// a helper the escape routes below import from, with names a reader must not reach
const UTIL = { util: 'import json\nfrom katta import db\nsecret = 1\n_private = 2\n\n\ndef f():\n    return 1\n' }
const ESCAPES = [
  ['the dunder dict of a helper', 'from . import util\n\n\ndef t():\n    return util.__dict__\n', 'compile'],
  ['the dunder builtins of a helper', 'from . import util\n\n\ndef t():\n    return util.__builtins__\n', 'compile'],
  ['the loader of a helper', 'from . import util\n\n\ndef t():\n    return util.__loader__\n', 'compile'],
  ['the globals of a helper function', 'from .util import f\n\n\ndef t():\n    return f.__globals__\n', 'compile'],
  ['import * from the folder', 'from . import *\n\n\ndef t():\n    return 1\n', 'compile'],
  ['import * from a helper', 'from .util import *\n\n\ndef t():\n    return 1\n', 'compile'],
  ['a name that starts with __ from the folder', 'from . import __builtins__\n\n\ndef t():\n    return 1\n', 'compile'],
  ['a name that starts with __ from a helper', 'from .util import __builtins__\n\n\ndef t():\n    return 1\n', 'compile'],
  ['a helper file that starts with __', 'from .__util import f\n\n\ndef t():\n    return 1\n', 'compile'],
  ['a private name of a helper', 'from .util import _private\n\n\ndef t():\n    return _private\n', 'load'],
  ['a module the helper imported (from)', 'from .util import json\n\n\ndef t():\n    return json\n', 'load'],
  ['a module the helper imported (attribute)', 'from . import util\n\n\ndef t():\n    return util.json\n', 'step'],
  ['the sys module through a helper name', 'from .util import sys\n\n\ndef t():\n    return sys\n', 'load'],
  ['assigning to an attribute of a helper', 'from . import util\nutil.secret = 2\n\n\ndef t():\n    return util.secret\n', 'compile'],
  ['deleting an attribute of a helper', 'from . import util\ndel util.secret\n\n\ndef t():\n    return 1\n', 'compile'],
  ['assigning through an alias of a helper', 'from . import util\nu = util\nu.secret = 2\n\n\ndef t():\n    return util.secret\n', 'load'],
  ['assigning through a getter-free alias at run time', 'from . import util\n\n\ndef t():\n    u = util\n    u.secret = 2\n    return util.secret\n', 'step'],
  ['a dunder through an import done inside a function', 'def t():\n    from . import util\n    return util.__dict__\n', 'compile'],
  ['a missing name through an import done inside a function', 'def t():\n    from .util import nothing\n    return nothing\n', 'step'],
  ['two dots inside a function', 'def t():\n    from .. import util\n    return 1\n', 'compile'],
  ['importing the harness from a helper by a relative name', 'from .. import _ksdk\n\n\ndef t():\n    return 1\n', 'compile'],
  ['importing the entry file from a helper by name', 'import routes\n\n\ndef t():\n    return 1\n', 'compile']
]
for (const [title, source, how] of ESCAPES) {
  // Intent: one route past the restricted Python through the helper rule; it must be stopped the way named, never worked
  test(`escape: ${title}`, async () => {
    const r = await attempt(source, UTIL)
    assert.notEqual(r.how, 'ok', JSON.stringify(r))
    assert.equal(r.how, how, JSON.stringify(r))
  })
}

// Intent: the helper's own file is checked as strictly as the entry file, so the same route written inside a helper is refused too
test('escape: the restricted checks apply to a helper file', async () => {
  for (const text of ['def f():\n    return f.__globals__\n', 'import os\n', 'def f():\n    return getattr(1, "x")\n', 'import sys\n', 'from .. import x\n', 'from . import *\n']) {
    const r = await go('from .bad import f\n\n\ndef t():\n    return f()\n', { bad: text })
    if (r.stage === 'compile') {
      assert.ok(r.errors.every((e) => e.file === 'svc/bad.py'), `${text}: ${JSON.stringify(r.errors)}`)
    } else {
      assert.ok(r.scenarios[0].status !== 'completed' || r.scenarios[0].steps.some((s) => !s.ok), text)
    }
  }
})

// Intent: a helper is given the same restricted builtins as the entry file: no getattr, no open, and `import os` is still refused at run time
test('escape: a helper has the restricted builtins and the import hook', async () => {
  const r = await attempt('from .bad import f\n\n\ndef t():\n    return f()\n', { bad: 'def f():\n    return __import__("os")\n' })
  assert.equal(r.how, 'compile')
  const r2 = await attempt('from .bad import f\n\n\ndef t():\n    return f()\n', { bad: 'def f():\n    return type(1).__mro__\n' })
  assert.equal(r2.how, 'compile')
  // the one route the checker cannot see: an import done at run time inside the helper goes through the same hook
  const r3 = await attempt('from .bad import f\n\n\ndef t():\n    return f()\n', { bad: 'def f():\n    import os\n    return os\n' })
  assert.equal(r3.how, 'step')
  assert.match(r3.message, /import of 'os' is not allowed/)
})

// Intent: names like json and katta are the harness's or the standard library's, so a file of the folder may not take them (JUDGE.md 6.1)
test('escape: helper files called json or katta are refused, and `import json` in the entry is still the library', async () => {
  for (const name of ['json', 'katta', 'contract', 'sys']) {
    const r = await go('def t():\n    return 1\n', { [name]: 'x = 1\n' })
    assert.equal(r.stage, 'compile', name)
    assert.match(r.errors[0].message, /is reserved/, name)
  }
  const ok = await attempt('import json\n\n\ndef t():\n    return json.dumps({"a": 1})\n', { util: 'x = 1\n' })
  assert.deepEqual(ok, { how: 'ok', value: '{"a": 1}' })
})

// Intent: a declaration that got past the static check (the name hidden behind a list) is still refused when the helper loads, naming the entry file
test('escape: a Cache line a helper hides from the checker is refused when the helper loads', async () => {
  const hidden = 'from katta import Cache as C\nmade = [C][0](ttl_seconds=60, eviction="lru", max_items=10)\n'
  const r = await attempt('from . import hid\n\n\ndef t():\n    return 1\n', { hid: hidden })
  assert.equal(r.how, 'load')
  assert.match(r.message, /can only be written in the entry file svc\/routes\.py/)
})

// Intent: a helper that works is handed over as itself, with its public names and nothing else
test('a helper\'s public names are what the importer sees, and dir() shows no more', async () => {
  const r = await attempt('from . import util\n\n\ndef t():\n    return [util.f(), util.secret, dir(util)]\n', UTIL)
  assert.deepEqual(r.value, [1, 1, ['db', 'f', 'secret']])
})

// ---- the partial Run and "Try an endpoint" on a folder solution (JUDGE.md 5.8, 5.9) ----

// Intent: a partial Run works on folders: the stub's folder does not block, the written server (with a helper) runs its tests, and the answer is Incomplete
test('a partial Run of a folder solution (one endpoint a stub, the other written with a helper) is Incomplete and runs the written one', async () => {
  const files = withHelpers({ 'redirect_service/routes.py': STUB_REDIRECT, 'redirect_service/expiry.py': null })
  const r = await judgeDesign(await getHost(), { judge: judgeFile(), canvas: canvas(), files, mode: 'run', phase: 'lld', lookup: url.lookup })
  assert.equal(r.verdict, 'Incomplete', r.message || JSON.stringify(r.errors))
  assert.deepEqual(Object.fromEntries(r.endpoints.map((e) => [e.name, `${e.state} ${e.passed}/${e.total}`])), { open_link: 'not_written 0/7', create_link: 'passed 1/7' })
})

// Intent: a helper of a part that no written code uses does not block a partial Run, as the part's own file does not
test('a helper that declares what only the entry file may, in a folder no written code uses, does not stop a partial Run', async () => {
  const files = withHelpers({ 'redirect_service/routes.py': STUB_REDIRECT, 'redirect_service/expiry.py': 'from katta import Cache\n\nc = Cache(ttl_seconds=60, eviction="lru", max_items=10)\n' })
  const r = await judgeDesign(await getHost(), { judge: judgeFile(), canvas: canvas(), files, mode: 'run', phase: 'lld', lookup: url.lookup })
  assert.equal(r.verdict, 'Incomplete', r.message || JSON.stringify(r.errors))
})

// Intent: "Try an endpoint" runs the folder solution in the same engine: the route, the reads and the cache are the parts' own, whoever wrote the line
test('tryEndpoints on a folder solution with helpers creates and opens a link', async () => {
  const create = { request: { endpoint: 'create_link', args: { url: 'https://example.com/a', alias: 'promo', expires_in_s: 0, idempotency_key: 'k1' } } }
  const open = { request: { endpoint: 'open_link', args: { code: 'promo' } } }
  const r = await tryEndpoints(await getHost(), { judge: judgeFile(), canvas: canvas(), files: withHelpers(), lookup: url.lookup, steps: [create, open, open] })
  assert.equal(r.ok, true, JSON.stringify(r))
  const [made, first, second] = r.steps
  assert.deepEqual(made.body, { code: 'promo', url: 'https://example.com/a' })
  assert.deepEqual(first.body, { code: 'promo', url: 'https://example.com/a' })
  assert.deepEqual([first.cacheMisses, first.cacheHits, second.cacheHits], [1, 0, 1])
  assert.deepEqual(made.problems, [])
})
