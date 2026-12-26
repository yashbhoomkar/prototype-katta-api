#!/usr/bin/env node
// Why this script: services.yaml changes what a named cloud service can take, and a correct drawing should stay correct when its
// basic parts are swapped for such a service. This swaps them, service by service, over every problem and lists what then fails.
// Usage: node scripts/hld-swap-services.js [slug ...]   (no slug: every problem with an hld/ folder)
const { prepareProblem, judgeDesign } = require('../judge2/hld')
const { parseYaml, buildDesignGraph } = require('../judge2/hld/load')
const { createNodeStore, DEFAULT_ROOT } = require('../judge2/hld/load/nodeStore')
const { problemsWithHld } = require('./hld-calibrate')

// Why a function: the failed tests with the reader's text, which names the part and the number that was passed
const failures = (result) => result.tests.filter((t) => t.status === 'fail')

// Why per problem: it is loaded once and its drawings are judged once per service that fits them, not once per pair of passes
async function swapProblem(slug, store) {
  const prepared = await prepareProblem({ problem: slug, store, mode: 'submit' })
  const found = []
  let judged = 0
  for (const file of store.listFiles(`${slug}/hld/designs/correct`).filter((n) => n.endsWith('.yaml'))) {
    const rel = `${slug}/hld/designs/correct/${file}`
    const doc = parseYaml(await store.readText(rel), rel)
    // Why the judge's own loader: it says which kind each part of the drawing is, vendor ids included
    const graph = buildDesignGraph(doc, prepared.capacity, { blocks: prepared.blocks })
    const kindOf = new Map(graph.parts.map((p) => [p.id, p.capKind]))
    for (const [service, { kind }] of Object.entries(prepared.capacity.services)) {
      if (!graph.parts.some((p) => p.capKind === kind)) continue
      const swapped = { ...doc, parts: doc.parts.map((p) => (kindOf.get(p.id) === kind ? { ...p, kind: service } : p)) }
      judged++
      const failed = failures(judgeDesign(prepared, swapped))
      if (failed.length > 0) found.push({ service, drawing: `${slug}/${file.replace(/\.yaml$/, '')}`, failed })
    }
  }
  return { judged, found }
}

// Why grouped by service: one wrong number shows up as the same failure on many drawings
async function main() {
  const store = createNodeStore()
  const args = process.argv.slice(2)
  const byService = new Map()
  let judged = 0
  for (const slug of args.length > 0 ? args : problemsWithHld(DEFAULT_ROOT)) {
    const r = await swapProblem(slug, store)
    judged += r.judged
    for (const f of r.found) (byService.get(f.service) ?? byService.set(f.service, []).get(f.service)).push(f)
  }
  for (const [service, list] of [...byService].sort()) {
    console.log(`\n${service}: ${list.length} drawing(s) fail`)
    for (const f of list) for (const t of f.failed) console.log(`  ${f.drawing}  ${t.id}  ${t.text ?? t.safe ?? t.title}`)
  }
  const failing = [...byService.values()].reduce((n, l) => n + l.length, 0)
  console.log(`\n${judged} swapped drawings judged, ${failing} fail`)
  process.exit(failing === 0 ? 0 : 1)
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e)
    process.exit(1)
  })
}

module.exports = { swapProblem }
