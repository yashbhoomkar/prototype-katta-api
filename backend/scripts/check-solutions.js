#!/usr/bin/env node
// Why this file exists: content/problems2/<slug>/lld/solution.yaml is what a reader is told is a right answer. Nothing else
// reads it here, so a wrong design name, a made-up figure or an internal note would reach the page unnoticed; this fails
// the build instead. Output: one line per error; exit code 1 on any error.
'use strict'

const fs = require('fs')
const path = require('path')
const YAML = require('yaml')
const { loadDesigns } = require('../judge2/lld/calibrate/designs')
const { problemsWithLld } = require('../judge2/lld/load/problemFiles')

// Why: the content folder is at the repository root, one level above backend/
const DEFAULT_ROOT = path.join(__dirname, '..', '..', 'content', 'problems2')
// Why exact keys: a mistyped key would silently leave a part of the tab empty
const LISTS = { how: [3, 5], why: [2, 4], tradeoffs: [2, 3] }
const KEYS = ['design', 'title', 'summary', ...Object.keys(LISTS)]
// Why: the title is a heading on one or two lines
const TITLE_LIMIT = 80
// Why: the design name becomes part of a path, so it must not be able to leave designs/correct
const FOLDER_NAME = /^[a-z0-9][a-z0-9-]*$/
// Why not shown to readers: the README says how the design is judged and drawing.yaml holds its sizes
const NOT_SHOWN = new Set(['README', 'drawing.yaml'])
// Why: words about how answers are tested and our own documents mean nothing to a reader and would give the tests away
const BANNED = [
  /calibrat/i, /\bjudges?\b/i, /\b[LH]-[A-Z]\d+/, /hidden tests?/i, /visible tests?/i, /\b\d\d-[A-Z][A-Z0-9-]*\.md\b/,
  /\bproblem\.yaml\b/, /\bdrawing\.yaml\b/, /\blld\.yaml\b/, /\bsection \d/i,
]

// Why: "10,000", "10_000" and "10000" are the same figure
const numbersIn = (text) => String(text).replace(/(\d)[,_](?=\d{3})/g, '$1').match(/\d+(?:\.\d+)?/g) || []

// Why: a name such as "kv-direct" must not match inside a longer word or name
const hasName = (text, name) => new RegExp(`(?<![\\w-])${name}(?![\\w-])`).test(text)

// Why: one list of what a reader may not see, for the texts and for the design's files alike
function bannedIn(text, others) {
  const found = BANNED.map((re) => (text.match(re) || [])[0]).filter(Boolean)
  return [...found, ...others.filter((name) => hasName(text, name))]
}

// Why its own function: the shape must hold before the texts can be read; -> the texts, or null
function textsOf(doc, err) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return err('must be a set of keys')
  let ok = true
  const bad = (msg) => { ok = false; err(msg) }
  for (const key of Object.keys(doc)) if (!KEYS.includes(key)) bad(`${key}: unknown key`)
  for (const key of KEYS) if (doc[key] === undefined) bad(`${key}: is required`)
  const filled = (v) => typeof v === 'string' && v.trim() !== ''
  for (const key of ['design', 'title', 'summary']) if (doc[key] !== undefined && !filled(doc[key])) bad(`${key}: must be a non-empty string`)
  for (const [key, [min, max]] of Object.entries(LISTS)) {
    const list = doc[key]
    if (list === undefined) continue
    if (!Array.isArray(list) || list.length < min || list.length > max) bad(`${key}: must be a list of ${min} to ${max}`)
    else if (!list.every(filled)) bad(`${key}: every entry must be a non-empty string`)
  }
  if (!ok) return null
  if (doc.title.length >= TITLE_LIMIT) err(`title: must be under ${TITLE_LIMIT} characters`)
  return [doc.title, doc.summary, ...Object.keys(LISTS).flatMap((key) => doc[key])]
}

// Why one problem at a time: every error names its problem, and one broken file does not hide the others
function checkOne(slug, root, err) {
  const lld = path.join(root, slug, 'lld')
  const file = path.join(lld, 'solution.yaml')
  if (!fs.existsSync(file)) return err('is missing')
  let doc
  let designs
  try {
    doc = YAML.parse(fs.readFileSync(file, 'utf8'))
    designs = loadDesigns(slug, { root })
  } catch (e) {
    return err(`cannot be read: ${e.message.split('\n')[0]}`)
  }
  const texts = textsOf(doc, err)
  if (!texts) return
  if (!FOLDER_NAME.test(doc.design) || !designs.listed('correct').includes(doc.design)) {
    return err(`design: "${doc.design}" is not a folder in designs/correct`)
  }
  const folder = path.join(designs.dir, 'correct', doc.design)
  const files = Object.fromEntries(fs.readdirSync(folder).map((f) => [f, fs.readFileSync(path.join(folder, f), 'utf8')]))
  const shown = Object.keys(files).filter((f) => !NOT_SHOWN.has(f))
  const others = designs.names.map((n) => n.split('/')[1]).filter((n) => n !== doc.design)

  // Why: a figure a reader cannot find in the problem or the code is one we made up or worked out
  const known = new Set(numbersIn([fs.readFileSync(path.join(root, slug, 'problem.yaml'), 'utf8'), ...Object.values(files)].join('\n')))
  for (const text of texts) {
    for (const n of numbersIn(text)) if (!known.has(n)) err(`number ${n} is not in the problem or the design's files`)
    for (const word of bannedIn(text, others)) err(`a reader must not see "${word}"`)
    for (const [, name] of text.matchAll(/`([^`]*\.(?:py|yaml|sql))`/g)) {
      if (!shown.includes(name)) err(`\`${name}\` is not a file of the design`)
    }
  }
  for (const f of shown) for (const word of bannedIn(files[f], others)) err(`${doc.design}/${f}: a reader must not see "${word}"`)
}

// Why it returns the lines: tests assert on them without ending the process
function checkSolutions(root = DEFAULT_ROOT) {
  const errors = []
  for (const slug of problemsWithLld(root)) checkOne(slug, root, (msg) => { errors.push(`${slug}: solution.yaml: ${msg}`) })
  return errors
}

// Why: only when run as a command; tests require this file without exiting the test process
function main() {
  const root = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_ROOT
  const errors = checkSolutions(root)
  for (const line of errors) console.error(line)
  if (errors.length) {
    console.error(`check-solutions: ${errors.length} error(s)`)
    process.exit(1)
  }
  console.log(`check-solutions: ${problemsWithLld(root).length} solution(s) ok`)
}

if (require.main === module) main()

module.exports = { checkSolutions }
