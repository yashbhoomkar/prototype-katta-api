// tests: the LLD judge's gate, stage 0 (plan phase L7, 23-LLD-JUDGE-PLAN.md sections 4 and 11: "a hand-made 'HLD
// passed' record opens the gate"; 21-JUDGE-REWRITE.md sections 2 step 10, 7.1 and 8). The records live in a store
// held in memory, so no database is needed; the hash is the real one of gates/hldPassed.js, the one contract the two
// judges share (D14), so these tests also prove the gate reads the record the HLD judge writes.
const { test } = require('node:test')
const assert = require('node:assert')
const { hashDrawing } = require('../gates/hldPassed')
const { checkGate, REFUSALS } = require('../judge2/lld/gate/hldGate')

// Why a small canvas of the URL shortener's shape: the gate reads only judged content, so any drawing will do
const CANVAS = {
  parts: [
    { id: 'phone', kind: 'client', name: "Customer's phone", caller: 'customer' },
    { id: 'lb', kind: 'load-balancer', name: 'Load balancer', zone: null, sizes: { nodes: 2 } },
    { id: 'link_server', kind: 'server', name: 'Link server', zone: 'zone-a', sizes: { copies: 2 }, serves: ['GET /links/{code}', 'POST /links'] },
    { id: 'links_db', kind: 'sql-database', name: 'Links', zone: null, sizes: { replicas: 1 } },
  ],
  arrows: [{ from: 'phone', to: 'lb' }, { from: 'lb', to: 'link_server' }, { from: 'link_server', to: 'links_db' }],
}
const USER = '64b000000000000000000001'
const PROBLEM = 'url-shortener'

// Why a store with the HldRecordStore shape and nothing more: the gate must work with any store that has it
// (gates/hldPassed.js on the server), and a hand-made record is exactly what L7's "done when" asks for.
function memoryStore(records) {
  return {
    hashDrawing,
    findPassed: async ({ userId, problem, drawingHash }) => records.find((r) => String(r.userId) === String(userId) && r.problem === problem && r.drawingHash === drawingHash) || null,
    hasPassedProblem: async (userId, problem) => records.some((r) => String(r.userId) === String(userId) && r.problem === problem),
  }
}
const handMade = (canvas = CANVAS, extra = {}) => ({ userId: USER, problem: PROBLEM, drawingHash: hashDrawing(canvas), testsVersion: 3, problemVersion: 1, passedAt: new Date('2026-12-20T10:00:00Z'), ...extra })
const submit = (records, extra = {}) => checkGate({ mode: 'submit', userId: USER, problem: PROBLEM, canvas: CANVAS, records, ...extra })

// Why: Run for LLD needs no sign-in and no HLD pass (plan section 1's table), so the gate never reads a record
test('Run skips the gate: no store, no user, no record', async () => {
  assert.deepStrictEqual(await checkGate({ mode: 'run', problem: PROBLEM, canvas: CANVAS }), { open: true, skipped: true })
})

// Why: L7's "done when": a hand-made "HLD passed" record for this reader, problem and drawing opens Submit
test('a hand-made HLD passed record for this drawing opens the gate', async () => {
  const out = await submit(memoryStore([handMade()]), { testsVersion: 3 })
  assert.strictEqual(out.open, true)
  assert.strictEqual(out.skipped, false)
  assert.strictEqual(out.drawingHash, hashDrawing(CANVAS))
  assert.deepStrictEqual(out.record, { testsVersion: 3, problemVersion: 1, passedAt: new Date('2026-12-20T10:00:00Z') })
  assert.strictEqual(out.staleTests, false)
})

// Why: 21 section 7.1, stage 0: no pass at all refuses before judging with "Finish the HLD first"
test('no record refuses: Finish the HLD first', async () => {
  const out = await submit(memoryStore([]))
  assert.deepStrictEqual(out, { open: false, verdict: 'Refused', reason: 'no_record', message: 'Finish the HLD first' })
  // Why another reader's or another problem's pass does not count: the record is per reader and problem (D3)
  const others = memoryStore([handMade(CANVAS, { userId: '64b000000000000000000002' }), handMade(CANVAS, { problem: 'chat' })])
  assert.strictEqual((await submit(others)).reason, 'no_record')
})

// Why: 21 section 2 step 10: a design changed after HLD passed asks for Submit for HLD again; the gate tells this
// apart from "never passed", so a reader who passed is not sent back to the start
test('a stale record (the design changed) refuses: Your design changed: Submit for HLD again', async () => {
  const before = { ...CANVAS, parts: CANVAS.parts.map((p) => (p.id === 'link_server' ? { ...p, sizes: { copies: 3 } } : p)) }
  const out = await submit(memoryStore([handMade(before)]))
  assert.deepStrictEqual(out, { open: false, verdict: 'Refused', reason: 'design_changed', message: REFUSALS.design_changed })
  assert.strictEqual(out.message, 'Your design changed: Submit for HLD again')
  // Why an added arrow counts too: arrows are judged content (21 section 8)
  const moreArrows = { ...CANVAS, arrows: [...CANVAS.arrows, { from: 'lb', to: 'links_db' }] }
  assert.strictEqual((await checkGate({ mode: 'submit', userId: USER, problem: PROBLEM, canvas: moreArrows, records: memoryStore([handMade()]) })).reason, 'design_changed')
})

// Why: the drawing hash covers judged content only (21 section 8, owner 2026-12-20), and the LLD canvas's own fields
// (a part's file name, its settings) are not HLD's: changing them must not ask for a new Submit for HLD
test('positions, labels, file names and canvas settings do not close the gate', async () => {
  const moved = {
    ...CANVAS,
    camera: { x: 10, y: 20, zoom: 2 },
    parts: CANVAS.parts.map((p) => ({ ...p, name: `${p.name} (renamed)`, x: 100, y: 200, ...(p.kind === 'server' ? { file: 'api.py', settings: { timeout_seconds: 9 } } : {}) })),
  }
  const out = await checkGate({ mode: 'submit', userId: USER, problem: PROBLEM, canvas: moved, records: memoryStore([handMade()]) })
  assert.strictEqual(out.open, true)
})

// Why: 21 section 13 row 6: old marks stay, labelled with their version; the gate opens and says the pass is older
test('a pass of an older HLD tests version opens the gate and is marked stale', async () => {
  const out = await submit(memoryStore([handMade(CANVAS, { testsVersion: 2 })]), { testsVersion: 3 })
  assert.strictEqual(out.open, true)
  assert.strictEqual(out.staleTests, true)
  assert.strictEqual(out.record.testsVersion, 2)
})

// Why: the store is injected; a store that answers with a record that is not this reader's, problem's and drawing's
// must not open Submit
test('a record that does not match the request is not trusted', async () => {
  const lying = { ...memoryStore([]), findPassed: async () => handMade(CANVAS, { userId: '64b000000000000000000009' }) }
  assert.strictEqual((await submit(lying)).open, false)
})

// Why: Submit needs sign-in (plan section 1), and an unreadable drawing is the reader's to fix, not a server error
test('signed out and unreadable drawings are refused with their own reasons', async () => {
  assert.strictEqual((await submit(memoryStore([handMade()]), { userId: null })).reason, 'signed_out')
  assert.strictEqual((await submit(memoryStore([handMade()]), { canvas: { parts: 'x' } })).reason, 'unreadable')
  await assert.rejects(checkGate({ mode: 'judge', problem: PROBLEM, canvas: CANVAS }), /run' or 'submit/)
})
