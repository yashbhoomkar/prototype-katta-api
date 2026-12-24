#!/usr/bin/env node
'use strict'
// Why this file exists: `node scripts/problem-gen <author folder> [sample ...]` (from backend/) makes one new problem: it reads the
// statement and the tests from the context repo, adds what only an author can say, writes every file and runs both judges.
// The author folder holds: spec.yaml, solution.yaml, model.py (the rules), correct/<store>-<name>/ (code), wrong.yaml (changes of a correct one).
// With sample names it only judges those, to try code out; CONTEXT and OUT change the context repo and the content folder.
const fs = require('fs')
const os = require('os')
const path = require('path')
const YAML = require('yaml')
const { readSource } = require('./source')
const { checkSolutions } = require('../check-solutions')
const { toQuery } = require('./query')
const w = require('./write')
const { writeHld } = require('./hld')
const { lbNodes } = require('./drawings')

const CONTENT = process.env.OUT || path.join(__dirname, '..', '..', '..', 'content')
const CONTEXT = process.env.CONTEXT || path.join(__dirname, '..', '..', '..', '..', 'context')
// Why these: enough for every kind of store that can serve the problem; copies is what one load balancer reaches
const CAPS = { copies: 1000, replicas: 5, nodes: 16, shards: 24, parts: 30 }

// Why twice the largest size: a reader's design may need more parts than ours, and ours may still grow to be accepted. Why all
// zones together: a reader (and our LLD samples) may draw the servers as one part. Why the load balancer: it is counted in nodes too.
function capsFor(source) {
  const most = (size) => 2 * Math.max(...source.designs.map(size))
  // Why the source's caps replace the defaults but not the room for our own drawings: the first 12 problems state their caps per
  // part and zone (64 copies), while an LLD sample draws all servers as one part
  const floor = { ...CAPS, ...source.caps }
  return {
    ...floor, shards: Math.max(floor.shards, most((d) => d.shards)), nodes: Math.max(floor.nodes, most((d) => d.cache), 2 * lbNodes(source)),
    copies: Math.max(floor.copies, most((d) => d.servers * d.zones), most((d) => d.workers * d.zones)),
  }
}

async function main([author, ...only], log = console.log) {
  if (!author) throw new Error('usage: node scripts/problem-gen <author folder> [correct/x wrong/y ...]')
  const spec = YAML.parse(fs.readFileSync(path.join(author, 'spec.yaml'), 'utf8'))
  const wrongs = YAML.parse(fs.readFileSync(path.join(author, 'wrong.yaml'), 'utf8')) || {}
  const source = readSource(CONTEXT, spec.no)
  // Why before the edits: an edited test is then written with the paths that the page shows
  if (spec.query) toQuery(source, spec.query)
  if (spec.edit) edit(source, spec.edit)
  // Why a scratch folder for named samples: trying one piece of code must never touch finished content
  const root = only.length ? fs.mkdtempSync(path.join(os.tmpdir(), 'problem-gen-')) : path.join(CONTENT, 'problems2'), dir = path.join(root, source.slug)
  for (const j of ['hld', 'lld']) fs.mkdirSync(path.join(dir, j), { recursive: true })
  const put = (file, text) => fs.writeFileSync(path.join(dir, file), text)
  const caps = { ...capsFor(source), ...spec.caps }
  put('problem.yaml', w.problemYaml(source, spec, caps))
  put('hld/hld.yaml', w.hldYaml(source, spec))
  const tests = () => {
    put('hld/tests.visible.yaml', w.testsYaml(source.hld.visible, '# The HLD tests of this problem that the reader sees. Why visible: each is a promise of the rules in problem.yaml.'))
    put('hld/tests.hidden.yaml', w.testsYaml(source.hld.hidden, '# The HLD tests that stay on the server. Why hidden: a design should survive these loads, not be tuned to them.'))
    put('lld/tests.visible.yaml', w.testsYaml(source.lld.visible, '# The LLD tests of this problem that the reader sees. Why visible: each checks a rule or an error of problem.yaml.'))
    put('lld/tests.hidden.yaml', w.testsYaml(source.lld.hidden, '# The LLD tests that stay on the server. Why hidden: races and limits, other cases of the same stated rules.'))
  }
  tests()
  const hld = await writeHld(root, source, spec)
  put('lld/lld.yaml', w.lldYaml(source, spec))
  put('lld/model.py', w.modelPy(source, spec, fs.readFileSync(path.join(author, 'model.py'), 'utf8')))
  // Why required late: the Python runtime takes seconds to load, and most mistakes are found before it
  const notes = [...hld.notes, ...await require('./lld').fillLld({ root, author, source, spec, wrongs, hld, only, log })]
  if (only.length) {
    fs.rmSync(root, { recursive: true, force: true })
    log(`${notes.length ? `TO FIX:\n${notes.join('\n')}\n` : ''}Only looked at ${only.join(', ')}: nothing was saved`)
    return notes.length ? 1 : 0
  }
  tests()
  // Why at the end: the text is checked against the finished problem and the files of the design it names
  fs.copyFileSync(path.join(author, 'solution.yaml'), path.join(dir, 'lld', 'solution.yaml'))
  notes.push(...require('./lld').fileErrors(root, source.slug), ...checkSolutions(root).filter((l) => l.startsWith(`${source.slug}:`)))
  fs.writeFileSync(path.join(CONTENT, 'problems', `${source.slug}.json`), `${JSON.stringify(w.listEntry(source, spec), null, 2)}\n`)
  log(notes.length ? `TO FIX:\n${notes.join('\n')}` : `${source.slug}: all as expected`)
  return notes.length ? 1 : 0
}

// Why edits are data in the spec: a test that the statement does not support is changed in the open, with its reason
//   edit: { drop: [L-S-x-07], tests: { L-S-x-03: { title: ..., steps: [...] } } }
function edit(source, { drop = [], tests = {} }) {
  for (const judge of ['hld', 'lld']) for (const group of ['visible', 'hidden']) {
    source[judge][group] = source[judge][group].filter((t) => !drop.includes(t.id)).map((t) => ({ ...t, ...tests[t.id] }))
  }
  for (const f of source.flaws) f.tests = f.tests.filter((id) => !drop.includes(id))
}

if (require.main === module) main(process.argv.slice(2)).then((code) => { process.exitCode = code }, (e) => { console.error(e.message); process.exitCode = 1 })

module.exports = { main, capsFor }
