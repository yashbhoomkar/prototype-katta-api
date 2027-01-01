// Why: CI skips 45 minutes of judge checks when only words of a description changed. These tests hold the two programs
// that decide it (.github/scripts/only-words.py and scripts/same-judging.js) to "in doubt everything runs".
'use strict'

const test = require('node:test')
const assert = require('node:assert')
const { execFileSync, spawnSync } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { differs } = require('../scripts/same-judging')

const REPO = path.join(__dirname, '..', '..')
const ONLY_WORDS = path.join(REPO, '.github', 'scripts', 'only-words.py')
const NAME = 'content/problems2/demo/problem.yaml'

// a folder of its own for each test, removed after it
function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'words-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

// Why a copy of a real problem: its `when` states a limit and its rule a time, which the judge turns into requests
function problem(t) {
  const folder = path.join(temporary(t), 'uber-driver-earnings')
  fs.cpSync(path.join(REPO, 'content', 'problems2', 'uber-driver-earnings'), folder, { recursive: true })
  const file = path.join(folder, 'problem.yaml')
  const text = fs.readFileSync(file, 'utf8')
  // the judges that differ between `before` and the file as `after` leaves it
  return (after, before = (x) => x) => {
    fs.writeFileSync(file, after(text))
    return differs(file, before(text))
  }
}

// Why it fails on a missing sentence: a test that changes nothing would pass for the wrong reason
const swap = (from, to) => (text) => {
  assert.ok(text.includes(from), `the problem no longer says ${from}`)
  return text.replace(from, to)
}
const RULE = 'A new earning shows within 10 seconds.'

test('a changed story sentence is words only', (t) => {
  assert.deepStrictEqual(problem(t)(swap('after every trip', 'after each trip')), [])
})

test('a new limit in a `when` needs the full checks', (t) => {
  assert.deepStrictEqual(problem(t)(swap('above 1000000', 'above 2000000')), ['LLD'])
})

test('a new time in a rule needs the full checks', (t) => {
  const change = problem(t)
  assert.deepStrictEqual(change(swap(RULE, RULE.replace('10', '60')), swap(RULE, RULE.replace('10', '5'))), ['LLD'])
})

test('a rule said in other words, with the same meaning for the judge, is words only', (t) => {
  assert.deepStrictEqual(problem(t)(swap(RULE, 'Within 10 seconds a new earning can be seen.')), [])
})

// a description with the reader's words in all places, and data that uses the same names inside its examples
const DOC = {
  version: 1,
  story: 'A story.',
  endpoints: [{
    request: { body: { type: 'object', description: 'The order.', fields: { note: { type: 'string', description: 'A field.' } } } },
    examples: [{ request: { body: { note: 'a', list: [{ note: 'b' }] } }, response: { status: 200, body: { description: 'c' } } }],
  }],
}

// what only-words.py says of DOC after `change`. Why a real git repository: it reads the old file from a commit
function onlyWords(t, change, files = [NAME]) {
  const dir = temporary(t)
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir })
  const write = (doc) => fs.writeFileSync(path.join(dir, NAME), JSON.stringify(doc))
  fs.mkdirSync(path.dirname(path.join(dir, NAME)), { recursive: true })
  write(DOC)
  git('init', '-q')
  git('add', '-A')
  git('commit', '-qm', 'old')
  const doc = structuredClone(DOC)
  change(doc, path.join(dir, NAME), write)
  return spawnSync('python3', [ONLY_WORDS, 'HEAD', ...files], { cwd: dir }).status === 0
}

// the change of one value of the description, written to the file
const edit = (set) => (doc, _file, write) => { set(doc, doc.endpoints[0]); write(doc) }

test('words of the story, a body and a field may change, and the version', (t) => {
  assert.ok(onlyWords(t, edit((doc, ep) => {
    doc.version = 2
    doc.story = 'Another story.'
    ep.request.body.description = 'One order.'
    ep.request.body.fields.note.description = 'One field.'
  })))
})

test('a changed value inside an example is not words, also in a list', (t) => {
  assert.ok(!onlyWords(t, edit((_doc, ep) => { ep.examples[0].request.body.note = 'z' })))
  assert.ok(!onlyWords(t, edit((_doc, ep) => { ep.examples[0].request.body.list[0].note = 'z' })))
  assert.ok(!onlyWords(t, edit((_doc, ep) => { ep.examples[0].response.body.description = 'z' })))
})

test('a new or a deleted file is not words', (t) => {
  assert.ok(!onlyWords(t, (_doc, file) => fs.rmSync(file)))
  const added = 'content/problems2/new/problem.yaml'
  assert.ok(!onlyWords(t, (_doc, file) => {
    const to = path.join(path.dirname(file), '..', 'new')
    fs.mkdirSync(to)
    fs.copyFileSync(file, path.join(to, 'problem.yaml'))
  }, [added]))
})
