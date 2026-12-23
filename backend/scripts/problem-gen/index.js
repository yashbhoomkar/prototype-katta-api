#!/usr/bin/env node
'use strict'
// Why this file exists: `node scripts/problem-gen <author folder> [sample ...]` (from backend/) makes one new problem: it reads the
// statement and the tests from the context repo, adds what only an author can say, writes every file and runs both judges.
// The author folder holds: spec.yaml, model.py (the rules), correct/<store>-<name>/ (code), wrong.yaml (changes of a correct one).
// With sample names it only judges those, to try code out; CONTEXT and OUT change the context repo and the content folder.
const fs = require('fs')
const path = require('path')
const YAML = require('yaml')
const { readSource } = require('./source')
const w = require('./write')
const { writeHld } = require('./hld')

const CONTENT = process.env.OUT || path.join(__dirname, '..', '..', '..', 'content')
const CONTEXT = process.env.CONTEXT || path.join(__dirname, '..', '..', '..', '..', 'context')
// Why these: enough for every kind of store that can serve the problem; copies is what one load balancer reaches
const CAPS = { copies: 1000, replicas: 5, nodes: 16, shards: 24, parts: 30 }

async function main([author, ...only], log = console.log) {
  if (!author) throw new Error('usage: node scripts/problem-gen <author folder> [correct/x wrong/y ...]')
  const spec = YAML.parse(fs.readFileSync(path.join(author, 'spec.yaml'), 'utf8'))
  const wrongs = YAML.parse(fs.readFileSync(path.join(author, 'wrong.yaml'), 'utf8')) || {}
  const source = readSource(CONTEXT, spec.no)
  if (spec.edit) edit(source, spec.edit)
  const root = path.join(CONTENT, 'problems2'), dir = path.join(root, source.slug)
  for (const j of ['hld', 'lld']) fs.mkdirSync(path.join(dir, j), { recursive: true })
  const put = (file, text) => fs.writeFileSync(path.join(dir, file), text)
  // Why twice the largest size: a reader's design may need more parts than ours
  const needs = (key) => Math.max(...source.designs.map((d) => d[key] || 0))
  const caps = { ...CAPS, shards: Math.max(CAPS.shards, 2 * needs('shards')), nodes: Math.max(CAPS.nodes, 2 * needs('cache')), copies: Math.max(CAPS.copies, 2 * needs('servers')), ...spec.caps }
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
  tests()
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

module.exports = { main }
