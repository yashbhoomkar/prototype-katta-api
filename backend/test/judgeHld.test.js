// The HLD judge (JUDGE.md 5.7): a design with no code, judged on its canvas alone with the problem's own profiles.
// Why: the verdict is only worth showing if the reference passes it, the canvas mistakes the code judge catches on scale are caught here too, and the stored profiles are the reference's own.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { judgeDesign } = require('../judge/core/judge')
const { validateJudge } = require('../models/Judge')
const { referenceProfiles, lookup } = require('./hldKit')
const { loadSolution } = require('./calibration/kit')

// the real judge files: these tests judge every problem that has one
const DIR = path.join(__dirname, '..', '..', 'content', 'judges')
const judges = fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')))
// a files document with nothing in it: the design has no code
const NO_CODE = { language: 'python', files: {}, notes: {} }
// Why no host: the HLD judge runs no Python, so a design with no code must be judged without starting it (the browser's Run then needs no Pyodide)
const hld = (judge, canvas, mode = 'submit') => judgeDesign(null, { judge, canvas, files: NO_CODE, mode, lookup })
const CALIBRATION = fs.readdirSync(path.join(__dirname, 'calibration')).filter((f) => f !== 'kit.js').map((f) => require(`./calibration/${f}`))

for (const judge of judges) {
  // Intent: the reference design, drawn but not coded, must pass the HLD judge in both modes: a problem whose own solution fails it would be unsolvable on the design half.
  test(`${judge.slug}: the reference canvas with no code is Design Accepted in Run and Submit, naming the parts still to code`, async () => {
    const { canvas } = loadSolution(judge.slug)
    for (const mode of ['run', 'submit']) {
      const r = await hld(judge, structuredClone(canvas), mode)
      assert.equal(r.verdict, 'Design Accepted', `${mode}: ${r.message}`)
      assert.equal(r.hld, true)
      assert.ok(r.toCode.length > 0)
      assert.ok(r.scale && r.scale.tests.length > 0, 'it ran the scale tests')
    }
  })

  // Intent: a stored profile that no longer matches the reference would judge every design against yesterday's solution
  test(`${judge.slug}: its stored HLD profiles are the reference's own (node scripts/hld-profiles.js)`, async () => {
    const { functions, handler } = await referenceProfiles(judge)
    for (const f of judge.functions) assert.deepEqual(f.hld, functions[f.name] || {}, f.name)
    assert.deepEqual(judge.hldHandler || null, handler)
  })
}

// Intent: the canvas mistakes the code judge fails on scale (a missing cache, one server, no replica) are design mistakes, so the HLD judge fails them too.
// A wrong design that changes code is left out: its mistake is in code the HLD judge never reads.
for (const P of CALIBRATION) {
  const judge = judges.find((j) => j.slug === P.slug)
  for (const w of P.WRONG.filter((w) => !w.files && w.expect && ["Doesn't Scale", 'Not Fault Tolerant'].includes(w.expect.verdict))) {
    test(`${P.slug}: the canvas mistake "${w.id}" fails the HLD judge too`, async () => {
      const c = P.canvas()
      if (typeof w.canvas === 'function') w.canvas(c)
      const r = await hld(judge, c)
      assert.ok(["Doesn't Scale", 'Not Fault Tolerant'].includes(r.verdict), `${r.verdict}: ${r.message}`)
    })
  }
}

// the paste-bin judge, which most design-mistake tests below edit
const paste = judges.find((j) => j.slug === 'paste-bin')

// Intent: JUDGE.md 5.7: a function with no database behind it cannot be charged for its data work, so it is a Design Error that names the function and the server.
test('a server that reaches no database is a Design Error naming the function and the server', async () => {
  const c = loadSolution('paste-bin').canvas
  const stores = new Set(c.nodes.filter((n) => lookup.get(n.component).role === 'store').map((n) => n.id))
  c.nodes = c.nodes.filter((n) => !stores.has(n.id))
  c.edges = c.edges.filter((e) => !stores.has(e.to) && !stores.has(e.from))
  const r = await hld(paste, c)
  assert.equal(r.verdict, 'Design Error')
  assert.ok(r.errors.some((e) => e.code === 'hld_no_store'))
  assert.match(r.message, /reaches no database/)
})

// Intent: JUDGE.md 5.7: a function nobody can call, or whose server nobody reaches, has no traffic to judge, so it is a Design Error and not a pass.
test('a function whose client is not on the canvas, or reaches no server, is a Design Error', async () => {
  const c = loadSolution('paste-bin').canvas
  const clients = c.nodes.filter((n) => lookup.get(n.component).block === 'client')
  const noEdges = structuredClone(c)
  noEdges.edges = noEdges.edges.filter((e) => !clients.some((k) => k.id === e.from))
  const r = await hld(paste, noEdges)
  assert.ok(r.errors.some((e) => e.code === 'hld_no_server'), JSON.stringify(r.errors))
  const noClient = structuredClone(c)
  noClient.nodes = noClient.nodes.filter((n) => n.id !== clients[0].id)
  noClient.edges = noClient.edges.filter((e) => e.from !== clients[0].id)
  const s = await hld(paste, noClient)
  assert.ok(s.errors.some((e) => e.code === 'hld_no_client'), JSON.stringify(s.errors))
})

// Intent: a problem opens with its callers only, so a Run before anything is drawn must say what the design lacks, never that code failed to compile
test('a canvas with the callers only, or nothing at all, is a Design Error on every problem', async () => {
  for (const judge of judges) {
    const ids = [...new Set(judge.functions.map((f) => f.client))]
    const callers = ids.map((app, i) => ({ id: `n${i + 1}`, component: 'client', pos: [0, 0, i * 6], app }))
    for (const nodes of [callers, []]) {
      const r = await hld(judge, { v: 1, nodes, groups: [], edges: [] }, 'run')
      assert.equal(r.verdict, 'Design Error', `${judge.slug}: ${r.message}`)
      assert.equal(r.hld, true)
    }
  }
})

// Intent: JUDGE.md 5.7: a design with no code passes as Design Accepted and never Accepted, so it can't mark a problem solved; a coded reference is still Accepted, so the two judges stay apart.
test('an HLD verdict is never Accepted, and a coded reference still is (the two judges stay apart)', async () => {
  const r = await hld(paste, loadSolution('paste-bin').canvas)
  assert.notEqual(r.verdict, 'Accepted')
})

// Intent: the HLD judge multiplies traffic by the profile's numbers, so the judge file validator must refuse anything that is not a number of a known kind.
test('the judge file refuses an HLD profile that is not numbers of the known kinds', () => {
  const bad = structuredClone(paste)
  bad.functions[0].hld = { read: -1, reads: 2 }
  bad.hldHandler = 'x'
  const errors = validateJudge(bad, 'paste-bin.json')
  assert.ok(errors.some((e) => /functions\[0\]\.hld\.read /.test(e)), JSON.stringify(errors))
  assert.ok(errors.some((e) => /functions\[0\]\.hld\.reads /.test(e)))
  assert.ok(errors.some((e) => /hldHandler /.test(e)))
  assert.deepEqual(validateJudge(paste, 'paste-bin.json'), [], 'the real file is still valid')
})

// Intent: with no code, a client's calls stay on the server its other calls went to, so a customer app's reads don't land on the courier's server
test('order-status: each call is judged on the server the reference runs it on', () => {
  const { hldProfiles, hldCanvas } = require('../judge/core/hld')
  const { buildLayout } = require('../judge/core/parts')
  const judge = judges.find((j) => j.slug === 'order-status-updates')
  const layout = buildLayout(hldCanvas(loadSolution(judge.slug).canvas, lookup), lookup)
  const parts = Object.fromEntries([...hldProfiles({ judge, layout }).raws].map(([k, r]) => [k, r.part]))
  assert.deepEqual(parts, { get_status: 'customer_service', get_history: 'customer_service', place_order: 'customer_service', update_status: 'courier_service', 'handler:notifier.handle': 'notifier' })
})

// Intent: JUDGE.md 5.7. phase 'hld' is the design button: it judges the canvas whatever files exist, with no host, and never tells the reader to write code.
// Why the reference's own files: that is a design with complete code, which the old guess would have sent to the code judge.
test("phase 'hld' judges the canvas of a fully coded reference without a host and says nothing about code", async () => {
  const { canvas, files } = loadSolution('paste-bin')
  for (const mode of ['run', 'submit']) {
    const r = await judgeDesign(null, { judge: paste, canvas: structuredClone(canvas), files, mode, phase: 'hld', lookup })
    assert.equal(r.phase, 'hld')
    assert.equal(r.verdict, 'Design Accepted', `${mode}: ${r.message}`)
    assert.deepEqual(r.toCode, [])
    assert.doesNotMatch([r.message, ...r.hints.map((h) => h.message)].join(' '), /code/i)
  }
})
