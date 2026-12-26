'use strict'
// Why this file exists: `npm run judge2:lld:calibrate -- <slug> | --all` (23-LLD-JUDGE-PLAN.md section 8, rule 5): prints
// a short table of expected against actual and exits 1 on any difference. In backend/scripts beside hld-calibrate.js.
const { calibrate, defaultJobs } = require('../judge2/lld/calibrate/calibrate')
const { problemsWithLld } = require('../judge2/lld/load/problemFiles')
const { DEFAULT_ROOT } = require('../judge2/lld/submit/problems')

// Why padded by hand: a few columns need no table library
const pad = (s, n) => String(s).padEnd(n)

// Why the differences after the table: the table stays readable and each difference says what to fix
function print(slug, { rows, problems }, log) {
  // a part of few designs may have none of a small problem
  const width = Math.max(6, ...rows.map((r) => r.name.length))
  log(`${slug}:\n${pad('design', width)}  ${pad('expected', 22)}  ${pad('actual', 22)}  runner  node s  runner s  result`)
  for (const r of rows) {
    log(`${pad(r.name, width)}  ${pad(r.expected ?? '-', 22)}  ${pad(r.verdict, 22)}  ${pad(r.same ? 'same' : 'DIFF', 6)}  ${pad(r.seconds.node.toFixed(1), 6)}  ${pad(r.seconds.runner.toFixed(1), 8)}  ${r.problems.length ? 'DIFF' : 'ok'}`)
  }
  for (const r of rows) for (const p of r.problems) log(`  ${r.name}: ${p}`)
  for (const p of problems) log(`  ${p}`)
}

// Why it returns the exit code: CI fails on 1, and a test can call it without ending the process
async function main(argv, { root = process.env.PROBLEMS2_DIR || DEFAULT_ROOT, log = console.log } = {}) {
  const at = argv.indexOf('--part')
  // Why [1, 1] without it: the whole calibration
  const part = at < 0 ? [1, 1] : String(argv[at + 1]).split('/').map(Number)
  const rest = at < 0 ? argv : argv.filter((_, i) => i !== at && i !== at + 1)
  // Why checked: a mistyped part would judge nothing and read as a pass
  const badPart = part.length !== 2 || !part.every(Number.isInteger) || part[0] < 1 || part[0] > part[1]
  if (!rest.length || badPart) {
    log('usage: npm run judge2:lld:calibrate -- <slug> ... | --all [--part 1/2]')
    return 2
  }
  const slugs = rest.includes('--all') ? problemsWithLld(root) : rest
  if (!slugs.length) log('no problem has an lld/ folder')
  let failed = false
  let before = 0
  const started = Date.now()
  for (const slug of slugs) {
    const out = await calibrate(slug, { root, part, before })
    before += out.designs
    print(slug, out, log)
    if (!out.ok) failed = true
  }
  log(`${failed ? 'FAILED: results differ from what is expected' : 'OK'} (${((Date.now() - started) / 1000).toFixed(0)} s, ${defaultJobs()} side by side)`)
  return failed ? 1 : 0
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code }, (err) => { console.error(err.message); process.exitCode = 1 })
}

module.exports = { main }
