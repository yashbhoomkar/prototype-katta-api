#!/usr/bin/env node
// Reads and checks one problem's LLD files, content/problems2/<slug>/lld/ (23-LLD-JUDGE-PLAN.md sections 2, 7, 8).
// Why this file exists: the tests, settings and calibration designs are data, so every mistake in them that can be
// found without running anything must fail here, in CI, with the file and line, instead of turning into a wrong
// verdict for a reader. Running the designs against the tests is the calibrate command's job (L8/L9), not this one.
//
// It reads problem.yaml itself (each judge's own load/ does, 23 section 1) and never imports HLD code (D14).
// It does NOT validate problem.yaml against its schema: that is backend/scripts/check-problem.js (owned by neither judge).
//
// CLI: `npm run judge2:lld:check -- <slug>` (or `-- --all` for every problem with an lld/ folder, as CI runs it) prints
// one line per error, `<file>:<line>: <message>`, exit 1 on any error.
'use strict'

const fs = require('fs')
const path = require('path')
const YAML = require('yaml')
const Ajv2020 = require('ajv/dist/2020')
const { GENERIC, genericProblems } = require('./genericTests')
const { dataSize } = require('../meter/workload')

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
const CPP_FILE_RE = /^[a-z][a-z0-9_]*\.(cpp|h)$/
const DESIGN_FILE_RE = /^([a-z][a-z0-9_]*\.(py|sql|yaml|cql)|README)$/
// Why from generic.yaml: it lists the generic tests that exist
const GENERIC_IDS = new Set(GENERIC.map((g) => g.id))
// Why: a capture is a string that is exactly '$name'; '$$...' is the escape for a literal '$' (tests.schema.json).
const VAR_RE = /^\$([a-z_][a-z0-9_]*)$/

// Why compiled once per process: the CLI and the tests check many folders; compiling per folder repeats the work.
// strict stays on so a typo in a schema itself fails; strictRequired is off because "required" inside if/then names
// properties declared by the parent, as in check-problem.js. verbose gives each error its parentSchema, whose title
// says what a bad property name should have been (schemaErrors).
let validators = null
function getValidators() {
  if (!validators) {
    const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false, verbose: true })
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
// "propertyNames" errors are dropped too: ajv reports the bad key in the error under it, which carries propertyName.
function schemaErrors(yamlFile, ajvErrors, errors) {
  const seen = new Set()
  for (const e of ajvErrors) {
    if (e.keyword === 'if' || e.keyword === 'propertyNames') continue
    const keys = e.instancePath.split('/').slice(1).map((k) => k.replace(/~1/g, '/').replace(/~0/g, '~'))
    let message = e.message
    if (e.propertyName !== undefined) {
      // Why the key is named and pointed at: "must match pattern" on the parent map does not say which key is wrong.
      keys.push(e.propertyName)
      const title = e.parentSchema && e.parentSchema.title
      message = title ? `not ${title}` : `"${e.propertyName}" is not an allowed key here (${message})`
    } else if (e.keyword === 'additionalProperties') {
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

// A map, or {} for anything else. Why: problem.yaml is not schema-checked here (check-problem.js does that), so every
// nested read must survive a wrong shape instead of crashing the checker.
const mapOf = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {})

// Why only what the tests need: method, path segments and path_params rules, body field names, success status and
// fields, and the errors. An endpoint without a method or path is reported (file and line) and left out, because
// every test of it would otherwise crash the checker or match nothing.
function readEndpoints(problem, errors) {
  const err = (keys, message) => errors.push({ file: problem.label, line: lineOf(problem, keys), message: `${keys.join('.')}: ${message}` })
  const list = mapOf(problem.data).endpoints
  if (!Array.isArray(list)) {
    err(['endpoints'], list === undefined ? 'is missing; the tests need the endpoints' : 'must be a list of endpoints')
    return []
  }
  const out = []
  list.forEach((raw, i) => {
    const ep = mapOf(raw)
    if (typeof ep.method !== 'string' || !ep.method) return err(['endpoints', i], 'an endpoint needs a method')
    if (typeof ep.path !== 'string' || !ep.path.startsWith('/')) return err(['endpoints', i], 'an endpoint needs a path that starts with /')
    const request = mapOf(ep.request)
    const response = mapOf(ep.response)
    // Why compiled here, once: every literal segment of every send is checked against these rules.
    const pathParams = {}
    for (const [name, rule] of Object.entries(mapOf(request.path_params))) {
      const r = mapOf(rule)
      let pattern = null
      if (typeof r.pattern === 'string') {
        try {
          pattern = new RegExp(r.pattern)
        } catch (e) {
          err(['endpoints', i, 'request', 'path_params', name, 'pattern'], `is not a valid pattern (${e.message})`)
        }
      }
      pathParams[name] = { min: r.min_length, max: r.max_length, pattern, source: r.pattern }
    }
    out.push({
      method: ep.method,
      path: ep.path,
      segments: ep.path.split('/').slice(1),
      pathParams,
      bodyFields: request.body ? new Set(Object.keys(mapOf(mapOf(request.body).fields))) : null,
      status: response.status,
      responseFields: response.body ? new Set(Object.keys(mapOf(mapOf(response.body).fields))) : new Set(),
      errors: (Array.isArray(ep.errors) ? ep.errors : []).map((e) => ({ status: mapOf(e).status, code: mapOf(e).code })),
    })
  })
  return out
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
  // Why a status alone is allowed: the schema makes body optional, and "some 400" is a fair expectation when the
  // description lists more than one 400 and does not say which check comes first.
  if (expect.body === undefined) return
  const body = mapOf(expect.body)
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

// Why: main.py checks the path_params rules of problem.yaml (min_length, max_length, pattern) before any design code
// runs, so a literal segment that breaks them always gets the endpoint's 400; a test expecting anything else would
// fail every correct design. A captured '$name' is not checked: its value is only known when the test runs.
function checkPathParams(ep, concrete, expects, keys, err) {
  const segs = concrete.split('/').slice(1)
  ep.segments.forEach((s, i) => {
    const m = /^\{([^}]+)\}$/.exec(s)
    const rule = m && ep.pathParams[m[1]]
    if (!rule || VAR_RE.test(segs[i])) return
    // Why: '$$x' is the escape for a literal '$x' (tests.schema.json).
    const value = segs[i].startsWith('$$') ? segs[i].slice(1) : segs[i]
    let broken = null
    if (typeof rule.min === 'number' && value.length < rule.min) broken = `is shorter than min_length ${rule.min}`
    else if (typeof rule.max === 'number' && value.length > rule.max) broken = `is longer than max_length ${rule.max}`
    else if (rule.pattern && !rule.pattern.test(value)) broken = `does not match pattern ${rule.source}`
    if (!broken || expects.some(([e]) => e.status === 400)) return
    const codes = ep.errors.filter((e) => e.status === 400).map((e) => e.code)
    const answer = codes.length ? `400 ${codes.join(' or ')}` : '400'
    err([...keys, 'send'], `path parameter ${m[1]} "${value}" ${broken} (problem.yaml), so ${ep.method} ${ep.path} ` +
      `answers ${answer}, not what this step expects`)
  })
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
  const expects = step.expect ? [[step.expect, [...keys, 'expect']]] : (step.expect_any || []).map((e, i) => [e, [...keys, 'expect_any', i]])
  checkPathParams(ep, concrete, expects, keys, err)
  if (step.body) {
    if (!ep.bodyFields) err([...keys, 'body'], `${ep.method} ${ep.path} takes no body`)
    else {
      for (const field of Object.keys(step.body)) {
        if (!ep.bodyFields.has(field)) err([...keys, 'body', field], `${ep.method} ${ep.path} has no body field "${field}"`)
      }
    }
  }
  for (const [expect, ekeys] of expects) {
    checkExpect(ep, expect, ekeys, err)
    for (const name of varsIn(expect.body)) {
      if (bound.has(name)) continue
      if (mayCapture && step.expect) bound.add(name)
      else err([...ekeys, 'body'], `"$${name}" cannot be captured inside at_once or expect_any; capture it in a step of its own`)
    }
  }
}

// Checks one problem's lld/ folder. Returns { errors, lld, tests, visible, hidden, problem } where each error is
// { file, line, message }. Why `visible`, `hidden` and `problem` too (L8): the runner needs the rows by file and the
// description, and this function has already parsed them; parsing them again would repeat the work per load.
// Why errors are collected, not thrown: an author fixes a file faster seeing every mistake in one run.
function checkProblemFiles(slug, { root = DEFAULT_ROOT } = {}) {
  const errors = []
  const dir = path.join(root, slug)
  const lldDir = path.join(dir, 'lld')
  const rel = (name) => path.posix.join(slug, name)
  const { lld: validateLld, tests: validateTests } = getValidators()

  const problem = readYaml(path.join(dir, 'problem.yaml'), rel('problem.yaml'), errors)
  const endpoints = problem ? readEndpoints(problem, errors) : []

  const lld = readYaml(path.join(lldDir, 'lld.yaml'), rel('lld/lld.yaml'), errors)
  // Why null when lld.yaml is broken: the id prefix comes only from a valid lld.yaml, never guessed from the tests.
  let short = null
  if (lld) {
    if (!validateLld(lld.data)) schemaErrors(lld, validateLld.errors, errors)
    else {
      checkLld(lld, problem, errors)
      short = lld.data.short
    }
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
  checkCppDesigns(lldDir, rel, errors)
  // Why also lld.yaml's: a generic test has no row of its own, so its witnesses are named there (23 section 8, rule 1)
  const witnesses = lld && lld.data ? genericWitnesses(lld, designs, errors) : []
  if (schemaOk) checkTests(testFiles, endpoints, designs, short, rel, errors, witnesses)

  const rowsOf = (name) => (testFiles.find((f) => f.label === rel(`lld/${name}`)) || {}).data || []
  return { errors, lld: lld && lld.data, tests: testFiles.flatMap((f) => f.data || []), visible: rowsOf('tests.visible.yaml'), hidden: rowsOf('tests.hidden.yaml'), problem: problem && problem.data }
}

// The wrong designs lld.yaml's generic.catches names for tests that run, and errors for the other entries.
// Why refused before counting: a design named under a test that never runs is caught by nothing
function genericWitnesses(lld, designs, errors) {
  const generic = lld.data.generic || {}
  const skipped = new Set((Array.isArray(generic.skips) ? generic.skips : []).map((s) => s && s.test))
  const out = []
  for (const [id, names] of Object.entries(generic.catches || {})) {
    const bad = (message) => errors.push({ file: lld.label, line: lineOf(lld, ['generic', 'catches', id]), message: `generic.catches.${id}: ${message}` })
    if (!GENERIC.some((g) => g.id === id)) bad(`${id} is not a generic test (generic.yaml)`)
    else if (skipped.has(id)) bad(`${id} is skipped for this problem, so it catches nothing`)
    else {
      for (const c of Array.isArray(names) ? names : []) {
        if (!designs.wrong.includes(String(c).slice('wrong/'.length))) bad(`${c} is not a folder of designs/wrong/`)
        else out.push(c)
      }
    }
  }
  return out
}

// lld.yaml rules a schema cannot say: generic ids exist, a test is not both set and skipped, the problem version.
// Why after the schema: these rules read fields the schema has already made sure exist.
function checkLld(lld, problem, errors) {
  const err = (keys, message) => errors.push({ file: lld.label, line: lineOf(lld, keys), message: `${keys.join('.')}: ${message}` })
  const { settings, skips } = lld.data.generic
  for (const id of Object.keys(settings)) {
    if (!GENERIC_IDS.has(id)) err(['generic', 'settings', id], `${id} is not a generic test (L-G01 to L-G15l)`)
  }
  const skipped = new Set()
  skips.forEach((s, i) => {
    if (!GENERIC_IDS.has(s.test)) err(['generic', 'skips', i, 'test'], `${s.test} is not a generic test (L-G01 to L-G15l)`)
    if (skipped.has(s.test)) err(['generic', 'skips', i, 'test'], `${s.test} is skipped twice`)
    // Why: settings for a skipped test would never be used, which usually means the skip is a leftover.
    if (settings[s.test]) err(['generic', 'skips', i, 'test'], `${s.test} has settings and is skipped; keep one`)
    skipped.add(s.test)
  })
  for (const p of genericProblems(lld.data.generic)) err(['generic', ...p.keys], p.message)
  checkSample(lld, problem, err)
  const version = problem && problem.data && problem.data.version
  // Why only "newer": tests written for a later description than exists are a copy-paste mistake; an older
  // problem_version is allowed (it may still hold) and is the reviewer's call.
  if (version !== undefined && lld.data.problem_version > version) {
    err(['problem_version'], `is ${lld.data.problem_version} but problem.yaml is version ${version}`)
  }
}

// The meter's requests must cover the description: every endpoint has templates, and a path's {field} is one the
// sample's records keep. Why here: a missing one would only show as a request with no costs, deep in a result.
function checkSample(lld, problem, err) {
  const { record, endpoints } = lld.data.sample_workload
  const listed = problem && problem.data && problem.data.endpoints
  // Why: malformed endpoints are already reported by readEndpoints, and nothing can be said about requests for them
  if (!Array.isArray(listed)) return
  if (record.stand_in !== undefined) checkStandIn(record, problem, err)
  const known = listed.map((e) => `${e && e.method} ${e && e.path}`)
  const at = ['sample_workload', 'endpoints']
  for (const name of known) if (!endpoints[name]) err(at, `no requests for ${name}`)
  // Why the set-up requests too: a typo there would show only as "could not be sent" deep in a result
  const setUps = Object.values(endpoints).flat().flatMap((t) => (t.before || []).map((b) => b.send))
  for (const name of new Set([...Object.keys(endpoints), record.send, ...setUps])) if (!known.includes(name)) err(at, `${name} is not an endpoint of problem.yaml`)
  for (const name of known) {
    for (const [, field] of name.matchAll(/\{(\w+)\}/g)) {
      // Why any variant: when all of them fill the field themselves, the record need not keep it
      const own = (endpoints[name] || []).map((t) => Object.hasOwn(t.paths || {}, field) || (t.before || []).some((b) => (b.keep || []).includes(field)))
      if (!record.keep.includes(field) && !(own.length && own.every(Boolean))) err(['sample_workload', 'record'], `keep must hold ${field}, which ${name} needs`)
    }
  }
  // Why in order: a set-up request can use only what the record, its path's group or an earlier set-up gives; a field left
  // open would be sent as the text "{field}"
  const groups = [...record.send.matchAll(/\{(\w+)\}/g)].map(([, field]) => field)
  for (const [name, templates] of Object.entries(endpoints)) for (const template of templates) {
    const has = new Set([...record.keep, ...groups])
    for (const b of template.before || []) {
      for (const [, field] of b.send.matchAll(/\{(\w+)\}/g)) {
        if (!has.has(field) && !Object.hasOwn(b.paths || {}, field)) err([...at, name], `nothing fills ${field} of its set-up request ${b.send}`)
      }
      for (const field of b.keep || []) has.add(field)
    }
  }
}

// Why checked: the meter grows every size of this length up to the record's (meter.js restate), so a wrong name, a text
// that is filled in per request or one longer than the record would count bytes that no request carries
function checkStandIn(record, problem, err) {
  const keys = ['sample_workload', 'record', 'stand_in']
  const value = (record.body || {})[record.stand_in]
  if (typeof value !== 'string' || !value) return err(keys, `${record.stand_in} is not a text field of the record's body`)
  // Why any {name}: {n}, {pad} and a kept field are all replaced before the request is sent, so their length is not this one
  if (/\{\w+\}/.test(value)) return err(keys, `${record.stand_in} holds a placeholder; write the stand-in text out`)
  const { bytes } = dataSize(problem.data)
  if (value.length > bytes) err(keys, `${record.stand_in} is ${value.length} characters, longer than the record's ${bytes} bytes`)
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

// The same designs in C++ (languages/cpp/<group>/<name>/, calibrate/designs.js): code files only, and at least one right
// and one wrong. Why both: only then has it been shown that a right C++ design passes and a wrong one is caught.
function checkCppDesigns(lldDir, rel, errors) {
  const dir = path.join(lldDir, 'languages', 'cpp')
  if (!fs.existsSync(dir)) return
  for (const group of ['correct', 'wrong']) {
    const label = `lld/languages/cpp/${group}/`
    const names = fs.existsSync(path.join(dir, group)) ? fs.readdirSync(path.join(dir, group)).sort() : []
    if (!names.length) errors.push({ file: rel(label), line: null, message: 'has no design' })
    for (const name of names) {
      const files = fs.readdirSync(path.join(dir, group, name))
      for (const f of files) if (!CPP_FILE_RE.test(f)) errors.push({ file: rel(`${label}${name}/${f}`), line: null, message: 'is not a C++ file (.cpp, .h); tables and settings are those of the Python design' })
      if (!files.some((f) => f.endsWith('.cpp'))) errors.push({ file: rel(`${label}${name}/`), line: null, message: 'has no code (.cpp)' })
    }
  }
}

// The rules over all tests: ids, retired ids, witnesses, endpoints and captures.
// Why over both files at once: ids and witnesses are one space for the problem, whichever file a test is in.
function checkTests(testFiles, endpoints, designs, short, rel, errors, genericCaught = []) {
  const firstSeen = new Map()
  const caught = new Set(genericCaught.map((c) => String(c).slice('wrong/'.length)))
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
      // Why the prefix comes from lld.yaml's short: the ids of a problem share it (L-S-us-...), so another prefix is
      // a test copied from another problem. Taken from the problem, not from a majority of the tests, so the answer
      // never depends on how many tests were copied or in which file they sit.
      if (short && test.id.split('-')[2] !== short) err(['id'], `this problem's ids start with L-S-${short}- (short in lld.yaml)`)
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

// Every problem under `root` that has an lld/ folder, sorted. Why: CI checks them all, so a new problem's tests are
// checked from its first commit without anyone adding it to a list.
function problemsWithLld(root) {
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(root, d.name, 'lld')))
    .map((d) => d.name)
    .sort()
}

// Why the CLI lives in the same file: one command for authors and CI, and the npm script is only a line (no new tool).
// `--all` checks every problem with an lld/ folder (what CI runs); `log` is injectable so the tests read the output.
function main(argv, { root = DEFAULT_ROOT, log = console.log } = {}) {
  const arg = argv[0]
  if (!arg) {
    log('usage: npm run judge2:lld:check -- <slug> | --all')
    return 2
  }
  const slugs = arg === '--all' ? problemsWithLld(root) : [arg]
  let failed = false
  for (const slug of slugs) {
    const { errors, tests } = checkProblemFiles(slug, { root })
    for (const e of errors) log(`${e.file}${e.line ? `:${e.line}` : ''}: ${e.message}`)
    if (errors.length) failed = true
    else log(`${slug}: lld/ files OK (${tests.filter((t) => !t.retired).length} tests)`)
  }
  if (!slugs.length) log('no problem has an lld/ folder')
  return failed ? 1 : 0
}

if (require.main === module) process.exitCode = main(process.argv.slice(2))

module.exports = { checkProblemFiles, findEndpoint, problemsWithLld, main }
