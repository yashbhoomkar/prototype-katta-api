#!/usr/bin/env node
// `node backend/scripts/same-judging.js <base commit> <content/problems2/<slug>/problem.yaml> ...` (from the repository
// root): exit 0 when both judges make the same of the old and the new description.
// Why this file exists: CI skips the long judge checks when only words changed (.github/scripts/only-words.py), but the
// LLD judge makes tests from the sentences of `when` and `rules` (tests/kinds/probes.js, contract/shapes.js), so a new
// limit in a sentence changes tests. Nothing is judged here: the tests are only made, which takes a moment.
// Why it may answer "same" only for words: only-words.py has already shown that everything else is equal.
'use strict'

const { execFileSync } = require('child_process')
const fs = require('fs')
const path = require('path')
const YAML = require('yaml')
const { checkProblemFiles } = require('../judge2/lld/load/problemFiles')
const { prepareSuite } = require('../judge2/lld/runner/suite')
const { parseYaml } = require('../judge2/hld/load/store')
const { buildProblemSpec } = require('../judge2/hld/load/problemSpec')

// the types of the shape language (problem.schema.json), which is how a shape is told apart from other objects
const SHAPE_TYPES = new Set(['string', 'integer', 'number', 'boolean', 'list', 'object', 'null'])

// Why a text: one comparison covers every test, step and number. Why the description of a shape is left out: the checks
// of L-G01 carry the response's shape, words and all, and no check reads those words
function comparable(made) {
  return JSON.stringify(made, (key, value) => {
    if (value instanceof Map || value instanceof Set) return [...value]
    if (value && SHAPE_TYPES.has(value.type) && typeof value.description === 'string') {
      const { description, ...shape } = value
      return shape
    }
    return value
  })
}

// Why the same two calls as the server (lld/submit/problems.js): what is compared is what would judge a reader. The files
// of lld/ are read once, and only the description differs between the two suites
function lldMade(root, slug, docs) {
  if (!fs.existsSync(path.join(root, slug, 'lld', 'lld.yaml'))) return docs.map(() => null)
  const files = checkProblemFiles(slug, { root })
  if (files.errors.length) throw new Error(`the LLD files of ${slug} are broken`)
  const modelFile = path.join(root, slug, 'lld', 'model.py')
  const model = fs.existsSync(modelFile) ? fs.readFileSync(modelFile, 'utf8') : null
  return docs.map((problem) => {
    const suite = prepareSuite({ ...files, problem, model })
    if (suite.errors.length) throw new Error(`the LLD tests of ${slug} cannot be made`)
    return suite
  })
}

// Why without `version`: it says that the words are new, and it must stay free to change
function hldMade(root, slug, docs) {
  const file = path.join(root, slug, 'hld', 'hld.yaml')
  if (!fs.existsSync(file)) return docs.map(() => null)
  const hld = parseYaml(fs.readFileSync(file, 'utf8'), file)
  return docs.map((doc) => {
    const { version, ...spec } = buildProblemSpec(doc, hld)
    return spec
  })
}

// Why it names the judge: the log of CI then says why the full checks run. `file` is the new problem.yaml on disk,
// `oldText` the one of the base commit
function differs(file, oldText) {
  const folder = path.dirname(path.resolve(file))
  const root = path.dirname(folder)
  const slug = path.basename(folder)
  const docs = [oldText, fs.readFileSync(file, 'utf8')].map((text) => YAML.parse(text))
  return [['LLD', lldMade], ['HLD', hldMade]]
    .filter(([, made]) => {
      const [before, after] = made(root, slug, docs)
      return comparable(before) !== comparable(after)
    })
    .map(([judge]) => judge)
}

// Why any error means "not the same": in doubt everything runs
function main([base, ...files]) {
  let same = files.length > 0
  for (const file of files) {
    try {
      const judges = differs(file, execFileSync('git', ['show', `${base}:${file}`], { encoding: 'utf8' }))
      if (judges.length) same = false
      console.log(`${file}: ${judges.length ? `the ${judges.join(' and ')} judge makes other tests of it` : 'words only'}`)
    } catch (e) {
      same = false
      console.log(`${file}: cannot be compared: ${e.message.split('\n')[0]}`)
    }
  }
  process.exitCode = same ? 0 : 1
}

if (require.main === module) main(process.argv.slice(2))

module.exports = { differs }
