#!/usr/bin/env node
// Why this file exists: 22-HLD-JUDGE-PLAN.md section 7, rule 5: "One command checks it: `npm run judge2:hld:calibrate -- <slug>` runs
// every drawing of the problem against every HLD test and prints expected against actual." It is how the judge is checked against
// itself (D14), so a change to an engine number, a test or a drawing that makes a correct design fail, or a wrong design pass, fails
// CI instead of reaching a reader. It lives in backend/scripts beside check-problem.js because it uses fs and ajv, which the judge
// itself may not (the judge runs in the browser too).
//
// What it checks, per problem (the exit code is 1 if any of these is false):
//   1. every file is valid: hld.yaml, the tests files and every drawing against their JSON schemas
//   2. there are at least 3 correct drawings (22 section 7, rule 2)
//   3. every correct drawing gets Design Accepted
//   4. every wrong drawing FAILS every test in its `must_fail` ("at least" those; see below)
//   5. every problem-specific test has a witness: each drawing in its `catches` exists and fails it (rule 1), and `catches` and
//      `must_fail` agree both ways (the schema says "the calibrate command checks the two agree")
// Decision (owner to confirm): a wrong drawing may fail MORE than its must_fail, because a drawing with one flaw often has a second
// consequence (a single database fails "one unit down" and also "a part dies"). Extras are printed, not failed. `--exact` makes them
// failures, for the day the owner wants the strict reading.
//
// Usage: node scripts/hld-calibrate.js [--exact] [slug ...]   (no slug: every problem that has an hld/ folder)
// Output: one line per drawing, then the witness lines; the last line says OK or what failed.
'use strict'

const fs = require('fs')
const path = require('path')
const { compileSchema } = require('./check-problem')
const { prepareProblem, judgeDesign } = require('../judge2/hld')
const { parseYaml, HldLoadError } = require('../judge2/hld/load')
const { createNodeStore, DEFAULT_ROOT } = require('../judge2/hld/load/nodeStore')

const SCHEMAS = path.join(__dirname, '..', 'judge2', 'hld', 'schema')
// Why a minimum of 3: one correct drawing proves little; three different ones show the judge does not only accept one shape (22 section 7)
const MIN_CORRECT = 3

// Why compiled once per run: three small schemas, used for every problem
const validators = {}
// Why a cache: three schemas, each compiled once per run
function validator(name) {
  validators[name] ??= compileSchema(path.join(SCHEMAS, `${name}.schema.json`))
  return validators[name]
}

// Why a function: ajv's messages name a JSON pointer; authors read "parts[3].sizes", so say it that way
function schemaErrors(name, doc, file) {
  const v = validator(name)
  if (v(doc)) return []
  return v.errors.filter((e) => e.keyword !== 'if').map((e) => {
    let where = e.instancePath.split('/').slice(1).reduce((acc, p) => (/^\d+$/.test(p) ? `${acc}[${p}]` : acc ? `${acc}.${p}` : p), '') || '(file)'
    if (e.keyword === 'additionalProperties') where += `.${e.params.additionalProperty}`
    return `${file}: ${where}: ${e.message}`
  })
}

// Why one function per problem: the tests call it with a temporary store and a throwaway problem; the command line calls it per slug
async function calibrate(slug, { store = createNodeStore(), exact = false } = {}) {
  const lines = []
  const errors = []
  const fail = (m) => errors.push(m)
  const dir = `${slug}/hld`

  // 1. the files and their schemas
  const hldText = await store.readText(`${dir}/hld.yaml`)
  if (hldText === null) return { lines, errors: [`${dir}/hld.yaml: missing`], rows: [] }
  const readYaml = async (rel) => {
    const text = await store.readText(rel)
    return text === null ? null : parseYaml(text, rel)
  }
  for (const e of schemaErrors('hld', parseYaml(hldText, `${dir}/hld.yaml`), `${dir}/hld.yaml`)) fail(e)
  for (const f of ['tests.visible.yaml', 'tests.hidden.yaml']) {
    const doc = await readYaml(`${dir}/${f}`)
    if (doc !== null) for (const e of schemaErrors('tests', doc, `${dir}/${f}`)) fail(e)
  }

  // 2. the drawings
  const drawings = []
  for (const expect of ['correct', 'wrong']) {
    for (const f of store.listFiles(`${dir}/designs/${expect}`).filter((n) => n.endsWith('.yaml'))) {
      const rel = `${dir}/designs/${expect}/${f}`
      const doc = await readYaml(rel)
      for (const e of schemaErrors('design', doc, rel)) fail(e)
      if (doc.expect !== expect) fail(`${rel}: expect is "${doc.expect}" but the file is in designs/${expect}/`)
      drawings.push({ name: `${expect}/${f.replace(/\.yaml$/, '')}`, expect, doc })
    }
  }
  const correct = drawings.filter((d) => d.expect === 'correct')
  if (correct.length < MIN_CORRECT) fail(`${dir}/designs/correct: has ${correct.length} drawings; at least ${MIN_CORRECT} are needed`)
  if (errors.length > 0) return { lines, errors, rows: [] }

  // 3. every drawing against every test (Submit: all of them)
  let prepared
  try {
    prepared = await prepareProblem({ problem: slug, store, mode: 'submit' })
  } catch (e) {
    if (e instanceof HldLoadError) return { lines, errors: e.problems.map((p) => `${slug}: ${p.where}: ${p.message}`), rows: [] }
    throw e
  }
  const ids = new Set(prepared.plan.map((t) => t.id))
  const rows = []
  for (const d of drawings) {
    const result = judgeDesign(prepared, d.doc)
    const failed = result.tests.filter((t) => t.status === 'fail').map((t) => t.id)
    rows.push({ name: d.name, expect: d.expect, result, failed })
    if (d.expect === 'correct') {
      if (result.verdict !== 'design_accepted') fail(`${d.name}: should be Design Accepted but is ${result.verdictTitle} (failed ${failed.join(', ')})`)
      lines.push(`${d.name.padEnd(42)} Design Accepted${result.verdict === 'design_accepted' ? '' : `   <- ${result.verdictTitle}: ${failed.join(', ')}`}`)
      continue
    }
    const must = d.doc.must_fail
    const missing = must.filter((id) => !failed.includes(id))
    const extra = failed.filter((id) => !must.includes(id))
    for (const id of must) if (!ids.has(id)) fail(`${d.name}: must_fail names ${id}, which is not a test of this problem`)
    if (missing.length > 0) fail(`${d.name}: should fail ${missing.join(', ')} but did not (${missing.map((id) => result.tests.find((t) => t.id === id)?.status ?? 'no such test').join(', ')})`)
    if (exact && extra.length > 0) fail(`${d.name}: also fails ${extra.join(', ')}, which is not in must_fail (--exact)`)
    lines.push(`${d.name.padEnd(42)} expected ${must.join(' ')} | actual ${failed.join(' ') || '(none)'}${extra.length > 0 ? ` | extra ${extra.join(' ')}` : ''}${missing.length > 0 ? ' | MISSING ' + missing.join(' ') : ''}   (${result.verdictTitle})`)
  }

  // 4. every problem-specific test has a witness, and catches and must_fail agree
  const byName = new Map(rows.map((r) => [r.name, r]))
  for (const t of prepared.plan.filter((x) => x.layer === 'specific')) {
    for (const w of t.catches) {
      const row = byName.get(w)
      if (!row) {
        fail(`${t.id}: catches ${w}, which is not a drawing of this problem`)
        continue
      }
      const ok = row.failed.includes(t.id)
      if (!ok) fail(`${t.id}: its witness ${w} does not fail it`)
      if (!(byName.get(w).result && drawings.find((d) => d.name === w).doc.must_fail?.includes(t.id))) fail(`${t.id}: catches ${w} but ${w} does not list ${t.id} in must_fail`)
      lines.push(`witness ${t.id} <- ${w}: ${ok ? 'fails it' : 'DOES NOT fail it'}`)
    }
  }
  for (const d of drawings.filter((x) => x.expect === 'wrong')) {
    for (const id of d.doc.must_fail.filter((m) => m.startsWith('H-S-'))) {
      const t = prepared.plan.find((x) => x.id === id)
      if (t && !t.catches.includes(d.name)) fail(`${d.name}: must_fail lists ${id}, but ${id} does not list ${d.name} in catches`)
    }
  }

  // generic tests that no drawing fails are not an error (a generic test need not have a witness), but the owner should know
  const unwitnessed = prepared.plan.filter((t) => t.layer === 'generic' && !rows.some((r) => r.failed.includes(t.id))).map((t) => t.id)
  if (unwitnessed.length > 0) lines.push(`generic tests no drawing fails (info): ${unwitnessed.join(', ')}`)
  return { lines, errors, rows, testsVersion: prepared.spec.hld.testsVersion, tests: prepared.plan.length }
}

// Why: with no slug the command checks every problem that has an hld/ folder, so a new problem is covered without editing CI
function problemsWithHld(root) {
  return fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && fs.existsSync(path.join(root, d.name, 'hld', 'hld.yaml'))).map((d) => d.name).sort()
}

// Why the exit code: CI must go red when any problem has an error, and the output above says which
async function main() {
  const args = process.argv.slice(2)
  const exact = args.includes('--exact')
  const slugs = args.filter((a) => !a.startsWith('--'))
  const list = slugs.length > 0 ? slugs : problemsWithHld(DEFAULT_ROOT)
  if (list.length === 0) {
    console.error('no problem with an hld/ folder')
    process.exit(1)
  }
  let bad = 0
  for (const slug of list) {
    const r = await calibrate(slug, { exact })
    console.log(`\n${slug}: tests version ${r.testsVersion ?? '?'}, ${r.tests ?? '?'} tests`)
    for (const l of r.lines) console.log(l)
    for (const e of r.errors) console.log(`ERROR ${e}`)
    console.log(r.errors.length === 0 ? `${slug}: OK` : `${slug}: ${r.errors.length} problem(s)`)
    bad += r.errors.length
  }
  process.exit(bad === 0 ? 0 : 1)
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e)
    process.exit(1)
  })
}

module.exports = { calibrate, problemsWithHld }
