'use strict'
// Why this file exists: draws the HLD samples of one problem and lets the HLD judge itself say whether their sizes are right.
// A good design is made larger until it is accepted; a flaw is made worse until each of its tests notices it. If a flaw is
// never noticed, that is reported: then the test or the flaw must change, not the judge.
const fs = require('fs')
const path = require('path')
const { prepareProblem, judgeDesign } = require('../../judge2/hld')
const { createNodeStore } = require('../../judge2/hld/load/nodeStore')
const { draw, drawingYaml, FLAWS, HARSHER, nameOf, up } = require('./drawings')

const failsOf = (r) => r.tests.filter((t) => t.status === 'fail')
// Why these steps: small enough to stay near the size that is needed
const LARGER = [1, 1.25, 1.5, 2, 3, 4]

// The smallest step up from `d` that `accepted` says yes to, or null
function grow(d, accepted) {
  for (const by of LARGER) {
    const bigger = { ...d, shards: up(d.shards, by), servers: up(d.servers, Math.min(by, 1.5)), cache: d.cache && Math.max(2, up(d.cache, by)), workers: d.workers && up(d.workers, by) }
    if (accepted(bigger)) return bigger
  }
  return null
}

// -> { designs: [{ name, d }], prepared, notes }. Writes hld/designs/ and returns the accepted designs with their sizes.
async function writeHld(root, source, spec) {
  const dir = path.join(root, source.slug, 'hld', 'designs')
  fs.rmSync(dir, { recursive: true, force: true })
  for (const g of ['correct', 'wrong']) fs.mkdirSync(path.join(dir, g), { recursive: true })
  const prepared = await prepareProblem({ problem: source.slug, store: createNodeStore(root), mode: 'submit' })
  const judge = (d) => judgeDesign(prepared, draw(source, spec, d))
  const notes = [], designs = []
  // Why at most three or four: enough to show that the tests force no single answer
  for (const given of spec.hld_designs || source.designs) {
    const d = grow(given, (x) => judge(x).verdict === 'design_accepted')
    if (!d) {
      notes.push(`HLD ${nameOf(given)} (${given.text}): not accepted: ${failsOf(judge(given)).map((t) => `${t.id} ${t.text || t.safe}`).join('; ')}`)
      continue
    }
    let name = nameOf(d)
    while (designs.some((x) => x.name === name)) name += '-b'
    designs.push({ name, d })
    fs.writeFileSync(path.join(dir, 'correct', `${name}.yaml`), drawingYaml(source, spec, d, { expect: 'correct' }))
  }
  const rows = [...source.hld.visible, ...source.hld.hidden]
  for (const flaw of source.flaws.filter((f) => f.judge === 'hld')) {
    // Why skipped: with its tests dropped there is nothing left that must notice it
    if (!flaw.tests.length) { notes.push(`HLD flaw ${flaw.name}: none of its tests is left`); continue }
    const { from, change } = FLAWS[flaw.name] || {}
    if (!change) { notes.push(`HLD flaw ${flaw.name}: no drawing known`); continue }
    // Why every good design is tried: a flaw may be hidden by a large cache in one and show in another
    const found = designs.filter((x) => from(x.d)).flatMap((x) => HARSHER.map((h) => ({ x, d: change(x.d, h) })))
      .map((t) => ({ ...t, failed: failsOf(judge(t.d)).map((r) => r.id) })).find((t) => flaw.tests.every((id) => t.failed.includes(id)))
    if (!found) { notes.push(`HLD flaw ${flaw.name}: never fails ${flaw.tests.join(', ')}`); continue }
    fs.writeFileSync(path.join(dir, 'wrong', `${flaw.name}.yaml`), drawingYaml(source, spec, found.d, { expect: 'wrong', mustFail: flaw.tests, why: `${flaw.flaw} Otherwise as correct/${found.x.name}:` }))
    flaw.made = true
  }
  // Why only flaws that were drawn: a test may not name a sample that does not exist
  const made = (id) => source.flaws.filter((f) => f.judge === 'hld' && f.made && f.tests.includes(id)).map((f) => `wrong/${f.name}`)
  for (const t of rows) { t.catches = made(t.id); if (!t.catches.length) notes.push(`HLD ${t.id}: no flawed design fails it`) }
  return { designs, prepared, notes }
}

module.exports = { writeHld, grow, failsOf }
