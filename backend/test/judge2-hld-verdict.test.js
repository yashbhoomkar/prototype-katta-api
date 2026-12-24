// tests: the verdict table and HldResult of the HLD judge (backend/judge2/hld/verdict and judge.js): the first failing stage decides,
// a skip never fails a design, Run sees the visible tests only, and a hidden test never carries a number.
// Why: the verdict is the one thing a reader acts on, and the hidden-test promise ("the details of a hidden test are not shown") is
// the judge's main guarantee to the problem author; both are single points of failure, so each has its own test.
const { test } = require('node:test')
const assert = require('node:assert')
const YAML = require('yaml')
const { prepareProblem, judgeDesign, judgeHld, VERDICTS, STAGES } = require('../judge2/hld')
const { verdictFor, STAGE_OF_VERDICT } = require('../judge2/hld/verdict')
const { busyBand } = require('../judge2/hld/verdict/bands')
const { tinyProblem, tinyHld, client, server, part, arrows, memoryStore, BOTH } = require('./judge2-hld-kit')

const files = (extra = {}) => ({ 'tiny/problem.yaml': YAML.stringify(tinyProblem()), 'tiny/hld/hld.yaml': YAML.stringify(tinyHld()), 'tiny/hld/tests.visible.yaml': '[]', 'tiny/hld/tests.hidden.yaml': '[]', ...extra })
const roomy = (o = {}) => ({
  parts: [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 2 }), server('srvA', o.copies ?? 8, BOTH, 'zone-a'), server('srvB', o.copies ?? 8, BOTH, o.zoneB ?? 'zone-b'), part('cache', 'cache', { nodes: 2 }), part('db', 'sql-database', { replicas: o.replicas ?? 2 }), ...(o.extra ?? [])],
  arrows: arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srvA'], ['lb', 'srvB'], ['srvA', 'cache'], ['srvB', 'cache'], ['srvA', 'db'], ['srvB', 'db']),
})

// Intent: the verdict follows the table of 21 section 6.1: nothing failing is Design Accepted, otherwise the earliest stage names it
test('verdictFor: the first failing stage decides, and a skip or a pass never does', () => {
  const r = (stage, status) => ({ stage, status })
  assert.deepStrictEqual(verdictFor([r('shape', 'pass'), r('chaos', 'skip')]), { verdict: 'design_accepted', stage: null })
  assert.deepStrictEqual(verdictFor([r('chaos', 'fail'), r('one_down', 'fail')]), { verdict: 'not_fault_tolerant', stage: 'one_down' })
  assert.deepStrictEqual(verdictFor([r('chaos', 'fail'), r('rush', 'fail'), r('zone_down', 'fail')]), { verdict: 'doesnt_scale', stage: 'rush' })
  assert.deepStrictEqual(verdictFor([r('headroom', 'fail'), r('shape', 'fail')]), { verdict: 'design_error', stage: 'shape' })
  assert.deepStrictEqual(STAGES.map((s) => s.id), ['shape', 'load', 'rush', 'headroom', 'one_down', 'zone_down', 'chaos'])
  assert.deepStrictEqual(STAGES.map((s) => s.verdict), ['design_error', 'doesnt_scale', 'doesnt_scale', 'doesnt_scale', 'not_fault_tolerant', 'not_fault_tolerant', 'not_fault_tolerant'])
  assert.deepStrictEqual(VERDICTS, { design_error: 'Design Error', doesnt_scale: "Doesn't Scale", not_fault_tolerant: 'Not Fault Tolerant', design_accepted: 'Design Accepted' })
  assert.deepStrictEqual(STAGE_OF_VERDICT, { design_error: 'shape', doesnt_scale: 'headroom', not_fault_tolerant: 'chaos' })
})

// Intent: the busy bands a hidden summary may name are four coarse ones, with the edges at 4 %, 70 % and 100 % ("equal to the limit" is not over)
test('busyBand: four coarse bands with the edges in the right place', () => {
  assert.deepStrictEqual([0, 0.0399, 0.04, 0.69, 0.7, 1, 1.01].map(busyBand), ['under 4 %', 'under 4 %', 'under 70 %', 'under 70 %', '70-100 %', '70-100 %', 'over 100 %'])
})

// Intent: the result has the fields a screen and a saved record need, and Run is marked incomplete
test('HldResult: carries the verdict, the tests version, and is incomplete in Run', async () => {
  const run = await judgeHld({ problem: 'tiny', design: roomy(), store: memoryStore(files()), mode: 'run' })
  const sub = await judgeHld({ problem: 'tiny', design: roomy(), store: memoryStore(files()), mode: 'submit' })
  for (const r of [run, sub]) {
    assert.deepStrictEqual([r.format, r.judge, r.problem, r.verdict, r.verdictTitle, r.stage], [1, 'hld', 'tiny', 'design_accepted', 'Design Accepted', null])
    assert.strictEqual(typeof r.testsVersion, 'number')
    assert.ok(r.parts.length > 0 && r.endpoints.length > 0)
  }
  assert.deepStrictEqual([run.complete, sub.complete], [false, true])
  assert.ok(run.tests.length < sub.tests.length)
})

// Intent: Run is the visible tests only, and the hidden problem file is not read at all (so a hidden row cannot leak through a Run)
test('Run judges visible tests only and does not read the hidden tests file', async () => {
  const read = []
  const inner = memoryStore(files())
  const store = { ...inner, readText: async (p) => { read.push(p); return inner.readText(p) } }
  const run = await judgeHld({ problem: 'tiny', design: roomy(), store, mode: 'run' })
  assert.ok(run.tests.every((t) => t.shown === 'visible'))
  assert.ok(!read.some((p) => p.includes('tests.hidden')))
  read.length = 0
  await judgeHld({ problem: 'tiny', design: roomy(), store, mode: 'submit' })
  assert.ok(read.some((p) => p.includes('tests.hidden')))
})

// Intent: a failing Run reports a verdict from the visible tests only: a design that fails only a hidden test is accepted in Run and
// refused in Submit, which is why Run is marked incomplete
test('a design that fails only a hidden test is accepted in Run and refused in Submit', async () => {
  // Why 6 copies per group: 2,400 a second is above 2 x the peak (headroom, visible) and below 3 x (rush hour, hidden)
  const d = roomy({ copies: 6 })
  const run = await judgeHld({ problem: 'tiny', design: d, store: memoryStore(files()), mode: 'run' })
  const sub = await judgeHld({ problem: 'tiny', design: d, store: memoryStore(files()), mode: 'submit' })
  assert.strictEqual(run.verdict, 'design_accepted')
  assert.strictEqual(run.complete, false)
  assert.strictEqual(sub.verdict, 'doesnt_scale')
  assert.strictEqual(sub.stage, 'rush')
})

// Intent: the promise to the author: a hidden test's result is a sentence with no number, and no `details` at all. Every hidden test is
// made to fail in turn on a design built to break it, and its summary is checked for digits, units and arrows
test('hidden tests never carry details, and a failing summary has no number but the "100 %" edge', async () => {
  const prepared = await prepareProblem({ problem: 'tiny', store: memoryStore(files()), mode: 'submit' })
  const bad = [
    roomy({ copies: 2 }),                         // fails rush hour (H-G08) and more
    roomy({ copies: 3, zoneB: 'zone-a' }),        // one zone, fails H-G13
    roomy({ replicas: 0 }),                       // fails H-G14 and H-G16
  ]
  const seen = new Set()
  for (const d of bad) {
    const r = judgeDesign(prepared, d)
    for (const t of r.tests.filter((x) => x.shown === 'hidden')) {
      assert.strictEqual(t.details, null, t.id)
      if (t.status !== 'fail') continue
      seen.add(t.id)
      // part ids, endpoint keys and zone names are names a reader drew or was given, not results: take them out before looking for numbers
      const names = [...d.parts.map((p) => p.id), ...prepared.spec.endpoints.map((e) => e.key), 'zone-a', 'zone-b', 'H-G\\d+'].sort((a, b) => b.length - a.length)
      let s = t.summary
      for (const n of names) s = s.split(n).join(' ')
      s = s.replace(/H-G\d+/g, ' ').replace(/over 100 %|under 4 %|under 70 %|70-100 %/g, ' ')
      assert.ok(!/\d/.test(s), `${t.id} leaks a number: ${t.summary}`)
      assert.ok(!/%/.test(s), `${t.id} leaks a percentage: ${t.summary}`)
    }
  }
  assert.ok(seen.size >= 2, `only ${[...seen]} failed`)
})

// Intent: a visible failure shows its numbers (the reader needs them to fix the drawing), a hidden one never does
test('visible failures carry details with numbers', async () => {
  const prepared = await prepareProblem({ problem: 'tiny', store: memoryStore(files()), mode: 'submit' })
  const r = judgeDesign(prepared, roomy({ copies: 2 }))
  const v = r.tests.find((t) => t.id === 'H-G06')
  assert.strictEqual(v.status, 'fail')
  assert.match(v.details.text, /\d+ % busy/)
})

// Intent: a drawing the loader cannot read is a Design Error with a result of its own, never a thrown error, and every other test is skipped
test('an unreadable drawing is a Design Error (H-G00) and everything else is skipped', async () => {
  const prepared = await prepareProblem({ problem: 'tiny', store: memoryStore(files()), mode: 'submit' })
  const r = judgeDesign(prepared, { parts: [client('u', 'user')], arrows: arrows(['u', 'nowhere']) })
  assert.strictEqual(r.verdict, 'design_error')
  assert.strictEqual(r.tests.find((t) => t.id === 'H-G00').status, 'fail')
  assert.ok(r.tests.filter((t) => t.id !== 'H-G00').every((t) => t.status === 'skip'))
})

// Intent: the unused-part warning (H-Q5) is a warning and never a failure, so a drawing with a spare box is still accepted
test('an unused part is a warning, not a failure', async () => {
  const prepared = await prepareProblem({ problem: 'tiny', store: memoryStore(files()), mode: 'submit' })
  const r = judgeDesign(prepared, roomy({ extra: [part('spare', 'cache', { nodes: 1 })] }))
  assert.strictEqual(r.verdict, 'design_accepted')
  assert.ok(r.warnings.some((w) => w.code === 'unused_part' && w.part === 'spare'))
})
