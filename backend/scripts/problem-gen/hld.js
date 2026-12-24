'use strict'
// Why this file exists: draws the HLD samples of one problem and lets the HLD judge itself say whether their sizes are right.
// A good design is made larger until it is accepted; a flaw is made worse until each of its tests notices it. If a flaw is
// never noticed, that is reported: then the test or the flaw must change, not the judge.
const fs = require('fs')
const path = require('path')
const { prepareProblem, judgeDesign } = require('../../judge2/hld')
const { createNodeStore } = require('../../judge2/hld/load/nodeStore')
const { draw, drawingYaml, FLAWS, HARSHER, KINDS, nameOf, up } = require('./drawings')

const failsOf = (r) => r.tests.filter((t) => t.status === 'fail')
// Why these steps: small enough to stay near the size that is needed
// (the large ones are for the first 12 problems, whose sizes are not in the context repo)
const LARGER = [1, 1.25, 1.5, 2, 3, 4, 6, 9, 13]

// The most units of a store and copies of a server that the page's canvas can set, from the same file the canvas reads
const COMPONENTS = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'content', 'components.json'), 'utf8')).components
const UNITS = { sql: 'shards', docs: 'shards', kv: 'partitions', wide: 'nodes' }
const limit = (block, key) => COMPONENTS.find((c) => c.id === block).props.find((p) => p.key === key).max
const drawable = (d) => d.shards <= limit(KINDS[d.store], UNITS[d.store]) && d.servers <= limit('server', 'instances')

// The smallest step up from `d` that `accepted` says yes to, or null
function grow(d, accepted) {
  for (const by of LARGER) {
    const bigger = { ...d, shards: up(d.shards, by), servers: up(d.servers, Math.min(by, 1.5)), cache: d.cache && Math.max(2, up(d.cache, by)), workers: d.workers && up(d.workers, by) }
    // Why refused: a design that a reader cannot draw shows nobody that the problem can be solved
    if (drawable(bigger) && accepted(bigger)) return bigger
  }
  return null
}

// The same sizes without the cache (or with one), with another number of zones, or with another store
const othersOf = (d) => [
  { ...d, cache: d.cache ? 0 : 2 },
  { ...d, zones: d.zones === 3 ? 2 : 3, servers: up(d.servers * d.zones, d.zones === 3 ? 1 / 2 : 1 / 3) },
  ...['sql', 'docs', 'kv', 'wide'].filter((k) => k !== d.store).map((store) => ({ ...d, store, replicas: store === 'sql' || store === 'docs' ? Math.max(1, d.replicas) : 0 })),
]

// The first design, made worse by `change` step by step, that `noticed` says yes to: { x: the good one, d: the flawed one }
function firstNoticed(designs, change, noticed) {
  for (const x of designs) for (const h of HARSHER) { const d = change(x.d, h); if (noticed(d)) return { x, d } }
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
  const listed = spec.hld_designs || source.designs, tries = [...listed]
  for (const given of tries) {
    if (!listed.includes(given) && designs.length >= 3) break
    const d = grow(given, (x) => judge(x).verdict === 'design_accepted')
    // Why others are tried: the checker needs three good designs, and a judge that changed since may refuse one of the given ones
    if (given === listed.at(-1) && designs.length + (d ? 1 : 0) < 3) tries.push(...othersOf(d || (designs[0] || {}).d || given))
    // Why no note while others are left to try: only fewer than three good designs is something to fix
    if (!d && !drawable(given)) continue
    if (!d && !listed.includes(given)) continue
    if (!d) {
      notes.push(`HLD ${nameOf(given)} (${given.text}): not accepted: ${failsOf(judge(given)).map((t) => `${t.id} ${t.summary}`).join('; ')}`)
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
    // Why no note: a flaw of a kind of design that we do not have; a test left without any flaw is noted below
    if (!designs.some((x) => from(x.d))) continue
    // Why every good design is tried: a flaw may be hidden by a large cache in one and show in another
    // and why the loop stops at the first hit: one run in the judge takes up to a second
    const found = firstNoticed(designs.filter((x) => from(x.d)), change, (d) => {
      const failed = failsOf(judge(d)).map((r) => r.id)
      return flaw.tests.every((id) => failed.includes(id))
    })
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
