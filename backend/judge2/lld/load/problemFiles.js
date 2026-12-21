#!/usr/bin/env node
// Reads and checks one problem's LLD files, content/problems2/<slug>/lld/ (23-LLD-JUDGE-PLAN.md sections 2, 7, 8).
// Why this file exists: the tests, settings and calibration designs are data, so every mistake in them that can be
// found without running anything must fail here, in CI, with the file and line, instead of turning into a wrong
// verdict for a reader. Running the designs against the tests is the calibrate command's job (L8/L9), not this one.
//
// It reads problem.yaml itself (each judge's own load/ does, 23 section 1) and never imports HLD code (D14).
// It does NOT validate problem.yaml against its schema: that is backend/scripts/check-problem.js (owned by neither judge).
//
// CLI: `npm run judge2:lld:check -- <slug>` prints one line per error, `<file>:<line>: <message>`, exit 1 on any error.
'use strict'

const fs = require('fs')
const path = require('path')
const YAML = require('yaml')
const Ajv2020 = require('ajv/dist/2020')

// Why the repository's content folder by default: the CLI and CI check the real problems; tests pass their own root.
const DEFAULT_ROOT = path.join(__dirname, '..', '..', '..', '..', 'content', 'problems2')
const SCHEMA_DIR = path.join(__dirname, '..', 'schema')
// Why both test files share one id space: a hidden test moved to visible keeps its id, so ids are unique across both.
const TEST_FILES = ['tests.visible.yaml', 'tests.hidden.yaml']
// Why 3: 21 section 7.3 and 23 section 8, rule 2: at least three different correct designs prove the judge forces no
// single answer.
const MIN_CORRECT_DESIGNS = 3
// Why these file kinds: a design is a folder of the reader's files (21 section 4.1: .py app code, .sql schema, .yaml
// configuration, .cql wide-column) plus the README that says why it is correct or wrong.
const DESIGN_FILE_RE = /^([a-z][a-z0-9_]*\.(py|sql|yaml|cql)|README)$/
// Why 1 to 15: the generic tests of 23 section 7.1. Replaced by judge2/lld/tests/generic.yaml once L9 writes it.
const GENERIC_IDS = new Set(Array.from({ length: 15 }, (_, i) => `L-G${String(i + 1).padStart(2, '0')}`))
// Why: a capture is a string that is exactly '$name'; '$$...' is the escape for a literal '$' (tests.schema.json).
const VAR_RE = /^\$([a-z_][a-z0-9_]*)$/

// Why compiled once per process: the CLI and the tests check many folders; compiling per folder repeats the work.
// strict stays on so a typo in a schema itself fails; strictRequired is off because "required" inside if/then names
// properties declared by the parent, as in check-problem.js.
let validators = null
function getValidators() {
  if (!validators) {
    const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false })
    const load = (name) => ajv.compile(JSON.parse(fs.readFileSync(path.join(SCHEMA_DIR, name), 'utf8')))
    validators = { lld: load('lld.schema.json'), tests: load('tests.schema.json') }
  }
  return validators
}

// ---- reading YAML with lines ---------------------------------------------------------------------------------------

// Why a parsed document and not plain data: every error should name the line of the key it is about, and only the
// document keeps the source ranges. `uniqueKeys` because a duplicated key silently drops the first value.
function readYaml(file, label, errors) {
  if (!fs.existsSync(file)) {
    errors.push({ file: label, line: null, message: 'is missing' })
    return null
  }
  const lineCounter = new YAML.LineCounter()
  const doc = YAML.parseDocument(fs.readFileSync(file, 'utf8'), { lineCounter, uniqueKeys: true, prettyErrors: false })
  if (doc.errors.length) {
    for (const e of doc.errors) {
      const line = e.pos ? lineCounter.linePos(e.pos[0]).line : null
      errors.push({ file: label, line, message: e.message.split(' at line ')[0].split('\n')[0] })
    }
    return null
  }
  return { data: doc.toJS(), doc, lineCounter, label }
}

// The line of the node at `keys` (map keys and list indexes), or of its nearest ancestor that exists.
// Why the key's line for a map entry: "line 12: unknown field" should point at the key the author typed.
function lineOf(yamlFile, keys) {
  const { doc, lineCounter } = yamlFile
  let node = doc.contents
  let line = node && node.range ? lineCounter.linePos(node.range[0]).line : null
  for (const key of keys) {
    let next = null
    let at = null
    if (YAML.isMap(node)) {
      const pair = node.items.find((p) => String(YAML.isScalar(p.key) ? p.key.value : p.key) === String(key))
      if (pair) {
        next = pair.value
        at = pair.key
      }
    } else if (YAML.isSeq(node)) {
      next = node.items[Number(key)]
      at = next
    }
    if (!at) break
    if (at.range) line = lineCounter.linePos(at.range[0]).line
    node = next
  }
  return line
}

// Why ajv's messages are reworded: an author needs which key is extra, which values are allowed and, for a step, that
// a step is one of three kinds. "if" errors are dropped: they only say a branch did not match, and the real error is
// reported next to them.
function schemaErrors(yamlFile, ajvErrors, errors) {
  const seen = new Set()
  for (const e of ajvErrors) {
    if (e.keyword === 'if') continue
    const keys = e.instancePath.split('/').slice(1).map((k) => k.replace(/~1/g, '/').replace(/~0/g, '~'))
    let message = e.message
    if (e.keyword === 'additionalProperties') {
      keys.push(e.params.additionalProperty)
      message = `"${e.params.additionalProperty}" is not allowed here (unknown field)`
    } else if (e.keyword === 'required') {
      message = e.params.missingProperty === 'send' && e.schemaPath.includes('/else/else/')
        ? 'a step is a send, an advance or an at_once'
        : `"${e.params.missingProperty}" is required`
    } else if (e.keyword === 'enum') {
      message = `${message}: ${e.params.allowedValues.join(', ')}`
    } else if (e.keyword === 'not') {
      message = 'a send has either expect or expect_any, not both'
    } else if (e.keyword === 'contains') {
      message = 'a race needs an at_once step'
    }
    const text = `${keys.length ? keys.join('.') : '(file)'}: ${message}`
    const line = lineOf(yamlFile, keys)
    // Why de-duplicated: allErrors can report the same problem twice through two paths of the schema.
    if (seen.has(`${line}:${text}`)) continue
    seen.add(`${line}:${text}`)
    errors.push({ file: yamlFile.label, line, message: text })
  }
}

// ---- problem.yaml: the endpoints the tests may use -----------------------------------------------------------------

// Why only what the tests need: method, path segments, body field names, success status and fields, and the errors.
function readEndpoints(problem) {
  return (problem.endpoints || []).map((ep) => ({
    method: ep.method,
    path: ep.path,
    segments: ep.path.split('/').slice(1),
    bodyFields: ep.request && ep.request.body ? new Set(Object.keys(ep.request.body.fields || {})) : null,
    status: ep.response && ep.response.status,
    responseFields: ep.response && ep.response.body ? new Set(Object.keys(ep.response.body.fields || {})) : new Set(),
    errors: (ep.errors || []).map((e) => ({ status: e.status, code: e.code })),
  }))
}

// The endpoint a concrete path belongs to. Why literal segments win: a template segment matches anything, so
// '/links/special' must prefer a literal '/links/special' endpoint over '/links/{code}' if both exist.
function findEndpoint(endpoints, method, concrete) {
  const segs = concrete.split('/').slice(1)
  let best = null
  let bestLiterals = -1
  for (const ep of endpoints) {
    if (ep.method !== method || ep.segments.length !== segs.length) continue
    let literals = 0
    const ok = ep.segments.every((s, i) => {
      if (/^\{[^}]+\}$/.test(s)) return true
      literals++
      return s === segs[i]
    })
    if (ok && literals > bestLiterals) {
      best = ep
      bestLiterals = literals
    }
  }
  return best
}

// ---- the checks ----------------------------------------------------------------------------------------------------

// Every '$name' in a value, in order. Why a walk: captures may sit at any depth of a body.
function varsIn(value, out = []) {
  if (typeof value === 'string') {
    const m = VAR_RE.exec(value)
    if (m) out.push(m[1])
  } else if (Array.isArray(value)) {
    value.forEach((v) => varsIn(v, out))
  } else if (value && typeof value === 'object') {
    Object.values(value).forEach((v) => varsIn(v, out))
  }
  return out
}

// Checks one expect against the endpoint: the status is the success status or a listed error, an error body is
// exactly {error: <code listed with that status>}, and a success body names only fields of the description.
// Why: a test may check only what the description says (21 section 3.1, Rules), so an expectation outside it would
// fail correct designs.
function checkExpect(ep, expect, keys, err) {
  if (expect.status === ep.status) {
    for (const field of Object.keys(expect.body || {})) {
      if (!ep.responseFields.has(field)) err([...keys, 'body', field], `${ep.method} ${ep.path} has no response field "${field}"`)
    }
    return
  }
  const listed = ep.errors.filter((e) => e.status === expect.status)
  if (!listed.length) {
    const allowed = [ep.status, ...new Set(ep.errors.map((e) => e.status))].join(', ')
    err([...keys, 'status'], `${ep.method} ${ep.path} never answers ${expect.status} (problem.yaml lists ${allowed})`)
    return
  }
  const body = expect.body || {}
  const keysOfBody = Object.keys(body)
  if (keysOfBody.length !== 1 || keysOfBody[0] !== 'error') {
    err([...keys, 'body'], `an error response is {error: <code>} (21 section 3.2)`)
    return
  }
  if (!listed.some((e) => e.code === body.error)) {
    err([...keys, 'body', 'error'], `${ep.method} ${ep.path} has no ${expect.status} error "${body.error}" ` +
      `(problem.yaml lists ${listed.map((e) => e.code).join(', ')})`)
  }
}

// Checks one send: its endpoint exists, its body fields exist, its expects fit, and its captures are bound in order.
// `bound` is the set of captures defined so far; `mayCapture` is false inside at_once and expect_any, because a
// value captured by only one of several possible outcomes would be undefined when another one happened.
function checkSend(step, keys, endpoints, bound, mayCapture, err) {
  const space = step.send.indexOf(' ')
  const method = step.send.slice(0, space)
  const concrete = step.send.slice(space + 1)
  for (const seg of concrete.split('/').slice(1)) {
    const m = VAR_RE.exec(seg)
    if (m && !bound.has(m[1])) err([...keys, 'send'], `"$${m[1]}" is used before a step captures it`)
  }
  for (const name of varsIn(step.body)) {
    if (!bound.has(name)) err([...keys, 'body'], `"$${name}" is used before a step captures it`)
  }
  const ep = findEndpoint(endpoints, method, concrete)
  if (!ep) {
    const known = endpoints.map((e) => `${e.method} ${e.path}`).join(', ')
    err([...keys, 'send'], `no endpoint ${step.send} in problem.yaml (it has ${known})`)
    return
  }
  if (step.body) {
    if (!ep.bodyFields) err([...keys, 'body'], `${ep.method} ${ep.path} takes no body`)
    else {
      for (const field of Object.keys(step.body)) {
        if (!ep.bodyFields.has(field)) err([...keys, 'body', field], `${ep.method} ${ep.path} has no body field "${field}"`)
      }
    }
  }
  const expects = step.expect ? [[step.expect, [...keys, 'expect']]] : (step.expect_any || []).map((e, i) => [e, [...keys, 'expect_any', i]])
  for (const [expect, ekeys] of expects) {
    checkExpect(ep, expect, ekeys, err)
    for (const name of varsIn(expect.body)) {
      if (bound.has(name)) continue
      if (mayCapture && step.expect) bound.add(name)
      else err([...ekeys, 'body'], `"$${name}" cannot be captured inside at_once or expect_any; capture it in a step of its own`)
    }
  }
}

// Checks one problem's lld/ folder. Returns { errors, lld, tests } where each error is { file, line, message }.
// Why errors are collected, not thrown: an author fixes a file faster seeing every mistake in one run.
function checkProblemFiles(slug, { root = DEFAULT_ROOT } = {}) {
  const errors = []
  const dir = path.join(root, slug)
  const lldDir = path.join(dir, 'lld')
  const rel = (name) => path.posix.join(slug, name)
  const { lld: validateLld, tests: validateTests } = getValidators()

  const problem = readYaml(path.join(dir, 'problem.yaml'), rel('problem.yaml'), errors)
  const endpoints = problem ? readEndpoints(problem.data || {}) : []

  const lld = readYaml(path.join(lldDir, 'lld.yaml'), rel('lld/lld.yaml'), errors)
  if (lld) {
    if (!validateLld(lld.data)) schemaErrors(lld, validateLld.errors, errors)
    else checkLld(lld, problem, errors)
  }

  // Why every file is checked before the cross-file rules: a schema error would make those rules report nonsense.
  const testFiles = []
  let schemaOk = true
  for (const name of TEST_FILES) {
    const file = readYaml(path.join(lldDir, name), rel(`lld/${name}`), errors)
    if (!file) {
      schemaOk = false
      continue
    }
    if (!validateTests(file.data)) {
      schemaErrors(file, validateTests.errors, errors)
      schemaOk = false
    }
    testFiles.push(file)
  }

  // Why required: L-G10 and L-G11 compare answers with the behaviour model (23 section 7.2), so a problem without one
  // cannot run its race and random tests.
  if (!fs.existsSync(path.join(lldDir, 'model.py'))) errors.push({ file: rel('lld/model.py'), line: null, message: 'is missing; the race and random tests need the behaviour model' })

  const designs = readDesigns(lldDir, rel, errors)
  if (schemaOk) checkTests(testFiles, endpoints, designs, rel, errors)

  return { errors, lld: lld && lld.data, tests: testFiles.flatMap((f) => f.data || []) }
}

// lld.yaml rules a schema cannot say: generic ids exist, a test is not both set and skipped, the problem version.
// Why after the schema: these rules read fields the schema has already made sure exist.
function checkLld(lld, problem, errors) {
  const err = (keys, message) => errors.push({ file: lld.label, line: lineOf(lld, keys), message: `${keys.join('.')}: ${message}` })
  const { settings, skips } = lld.data.generic
  for (const id of Object.keys(settings)) {
    if (!GENERIC_IDS.has(id)) err(['generic', 'settings', id], `${id} is not a generic test (L-G01 to L-G15)`)
  }
  const skipped = new Set()
  skips.forEach((s, i) => {
    if (!GENERIC_IDS.has(s.test)) err(['generic', 'skips', i, 'test'], `${s.test} is not a generic test (L-G01 to L-G15)`)
    if (skipped.has(s.test)) err(['generic', 'skips', i, 'test'], `${s.test} is skipped twice`)
    // Why: settings for a skipped test would never be used, which usually means the skip is a leftover.
    if (settings[s.test]) err(['generic', 'skips', i, 'test'], `${s.test} has settings and is skipped; keep one`)
    skipped.add(s.test)
  })
  const version = problem && problem.data && problem.data.version
  // Why only "newer": tests written for a later description than exists are a copy-paste mistake; an older
  // problem_version is allowed (it may still hold) and is the reviewer's call.
  if (version !== undefined && lld.data.problem_version > version) {
    err(['problem_version'], `is ${lld.data.problem_version} but problem.yaml is version ${version}`)
  }
}

// The design folders: names of correct/ and wrong/, each checked for a README and only the reader's kinds of file.
// Why the names are returned: the witness rules (catches exist, every wrong design is caught) need them.
function readDesigns(lldDir, rel, errors) {
  const out = { correct: [], wrong: [] }
  for (const group of ['correct', 'wrong']) {
    const groupDir = path.join(lldDir, 'designs', group)
    if (!fs.existsSync(groupDir)) {
      errors.push({ file: rel(`lld/designs/${group}/`), line: null, message: 'is missing' })
      continue
    }
    for (const entry of fs.readdirSync(groupDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const label = rel(`lld/designs/${group}/${entry.name}`)
      if (!entry.isDirectory()) {
        errors.push({ file: label, line: null, message: 'a design is a folder of the reader\'s files, not a file' })
        continue
      }
      const files = fs.readdirSync(path.join(groupDir, entry.name))
      for (const f of files) {
        if (!DESIGN_FILE_RE.test(f)) errors.push({ file: `${label}/${f}`, line: null, message: 'is not a reader\'s file (.py, .sql, .yaml, .cql) or README' })
      }
      if (!files.includes('README')) errors.push({ file: `${label}/`, line: null, message: 'has no README saying why it is correct or wrong' })
      if (!files.some((f) => f.endsWith('.py'))) errors.push({ file: `${label}/`, line: null, message: 'has no server or function code (.py)' })
      out[group].push(entry.name)
    }
  }
  if (out.correct.length < MIN_CORRECT_DESIGNS && fs.existsSync(path.join(lldDir, 'designs', 'correct'))) {
    errors.push({ file: rel('lld/designs/correct/'), line: null, message: `has ${out.correct.length} designs; at least ${MIN_CORRECT_DESIGNS} different correct designs are needed` })
  }
  return out
}

// The rules over all tests: ids, retired ids, witnesses, endpoints and captures.
// Why over both files at once: ids and witnesses are one space for the problem, whichever file a test is in.
function checkTests(testFiles, endpoints, designs, rel, errors) {
  const firstSeen = new Map()
  const shortSlugs = new Map()
  const caught = new Set()
  const wrong = new Set(designs.wrong)
  for (const file of testFiles) {
    file.data.forEach((test, i) => {
      const err = (keys, message) => errors.push({ file: file.label, line: lineOf(file, [i, ...keys]), message: `${test.id}: ${message}` })
      const earlier = firstSeen.get(test.id)
      if (earlier) {
        // Why its own message for a retired id: "never reused" (23 section 7) is the rule an author breaks by
        // giving a new test the number of an old one; a plain "duplicate" would not say which one to change.
        if (earlier.test.retired || test.retired) {
          const retired = earlier.test.retired ? earlier : { test, label: file.label }
          err(['id'], `id was retired on ${retired.test.retired} (${retired.label}) and is never reused; give this test a new number`)
        } else err(['id'], `id is also used in ${earlier.label}; ids are unique across both test files`)
      } else firstSeen.set(test.id, { test, label: file.label })
      const short = test.id.split('-')[2]
      shortSlugs.set(short, (shortSlugs.get(short) || 0) + 1)
      // Why a retired test is skipped from here on: it never runs, so its endpoints and witnesses may be gone.
      if (test.retired) return
      test.catches.forEach((c, j) => {
        const name = c.slice('wrong/'.length)
        if (!wrong.has(name)) err(['catches', j], `catches ${c}, but there is no folder designs/wrong/${name}`)
        else caught.add(name)
      })
      checkSteps(test, endpoints, err)
    })
  }
  // Why one short slug: the ids of a problem share its prefix (L-S-us-...), so another prefix is a copied test.
  if (shortSlugs.size > 1) {
    const [main] = [...shortSlugs.entries()].sort((a, b) => b[1] - a[1])[0]
    for (const file of testFiles) {
      file.data.forEach((test, i) => {
        if (test.id.split('-')[2] !== main) errors.push({ file: file.label, line: lineOf(file, [i, 'id']), message: `${test.id}: the other tests of this problem are L-S-${main}-NN` })
      })
    }
  }
  // Why: 23 section 8 rule 1 read from the other side; a wrong design no test fails is a mistake the tests miss.
  for (const name of designs.wrong) {
    if (!caught.has(name)) errors.push({ file: rel(`lld/designs/wrong/${name}/`), line: null, message: 'no active test catches this wrong design; add it to the catches of the test it must fail' })
  }
}

// The steps of one test, in order, with the captures bound so far; then the check's parameters.
// Why in order: a capture exists only after the step that captured it ran, exactly as the runner will run them.
function checkSteps(test, endpoints, err) {
  const bound = new Set()
  test.steps.forEach((step, s) => {
    if (step.send) checkSend(step, ['steps', s], endpoints, bound, true, err)
    else if (step.at_once) step.at_once.forEach((send, k) => checkSend(send, ['steps', s, 'at_once', k], endpoints, bound, false, err))
  })
  if (test.check && typeof test.check === 'object') {
    for (const name of varsIn(test.check.params)) {
      if (!bound.has(name)) err(['check', 'params'], `the check uses "$${name}", which no step captures`)
    }
  }
}

// Why the CLI lives in the same file: one command for authors and CI, and the npm script is only a line (no new tool).
function main(argv) {
  const slug = argv[0]
  if (!slug) {
    console.error('usage: npm run judge2:lld:check -- <slug>')
    return 2
  }
  const { errors, tests } = checkProblemFiles(slug)
  for (const e of errors) console.log(`${e.file}${e.line ? `:${e.line}` : ''}: ${e.message}`)
  if (errors.length) return 1
  console.log(`${slug}: lld/ files OK (${tests.filter((t) => !t.retired).length} tests)`)
  return 0
}

if (require.main === module) process.exitCode = main(process.argv.slice(2))

module.exports = { checkProblemFiles, findEndpoint }
