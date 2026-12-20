#!/usr/bin/env node
// Why this file exists: content/problems2/<slug>/problem.yaml is the one description that the page, main.py and BOTH judges read
// (21-JUDGE-REWRITE.md section 3). JSON Schema checks its shape; this script adds what a schema cannot say (shares sum to 1,
// callers exist, examples match their own shapes, paths are unique), so a broken description fails CI instead of being read
// differently by each judge. It lives in backend/scripts, beside the other scripts, because `yaml` and `ajv` are backend dependencies.
//
// Neutral by design (D14): it reads problem.yaml and problem.schema.json only, never <slug>/hld/ or <slug>/lld/.
// Output: one line per error, `<file>: <field>: <message>`; exit code 1 on any error, 0 otherwise.
'use strict'

const fs = require('fs')
const path = require('path')
const YAML = require('yaml')
const Ajv2020 = require('ajv/dist/2020')

// the content folder is at the repository root, one level above backend/
const DEFAULT_ROOT = path.join(__dirname, '..', '..', 'content', 'problems2')
const SCHEMA_NAME = 'problem.schema.json'
// shares are written as decimals (0.99 + 0.01), so a tiny tolerance avoids rejecting float noise but not a real 0.98 total
const SHARE_EPSILON = 1e-6

// Why: one compiled validator per run; compiling per file would repeat the same work for every problem.
// strict mode stays on so a typo in the schema itself (unknown keyword) fails here rather than being ignored; strictRequired is off
  // because "required" inside anyOf/oneOf branches legitimately names properties declared by the parent schema.
function compileSchema(schemaFile) {
  const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false })
  return ajv.compile(JSON.parse(fs.readFileSync(schemaFile, 'utf8')))
}

// Why: authors read "endpoints[0].request", not a JSON pointer, so each error names the field in the way the YAML is written.
function fieldName(pointer) {
  if (!pointer) return '(file)'
  return pointer
    .split('/')
    .slice(1)
    .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'))
    .reduce((acc, p) => (/^\d+$/.test(p) ? `${acc}[${p}]` : acc ? `${acc}.${p}` : p), '')
}

// Why: ajv's own wording leaves out which key is extra or which values are allowed, which is exactly what an author needs to fix it.
// "if" errors are dropped: they only say a conditional branch did not match, and the real error is reported next to them.
function schemaMessages(errors) {
  return errors
    .filter((e) => e.keyword !== 'if')
    .map((e) => {
      let field = fieldName(e.instancePath)
      let msg = e.message
      if (e.keyword === 'additionalProperties') {
        field = `${field === '(file)' ? '' : field + '.'}${e.params.additionalProperty}`
        msg = 'is not allowed here (unknown field)'
      } else if (e.keyword === 'required') {
        field = `${field === '(file)' ? '' : field + '.'}${e.params.missingProperty}`
        msg = 'is required'
      } else if (e.keyword === 'enum') {
        msg = `${msg}: ${e.params.allowedValues.join(', ')}`
      }
      return [field, msg]
    })
}

// ---- the payload shape matcher -------------------------------------------------------------------------------------

// Why: a shape's own limits can contradict each other (min_length 9, max_length 4) or hold a bad regex; the schema cannot see that,
// and such a shape would make every example, and every real request, fail in a confusing way.
function checkShapeSanity(shape, field, err) {
  const pair = (lo, hi) => {
    if (shape[lo] !== undefined && shape[hi] !== undefined && shape[lo] > shape[hi]) err(field, `${lo} is greater than ${hi}`)
  }
  pair('min_length', 'max_length')
  pair('min', 'max')
  pair('min_items', 'max_items')
  if (shape.pattern !== undefined) {
    try {
      new RegExp(shape.pattern)
    } catch (e) {
      err(field, `pattern is not a valid regular expression: ${e.message}`)
    }
  }
  if (shape.type === 'list') checkShapeSanity(shape.items, `${field}.items`, err)
  if (shape.type === 'object') {
    for (const [name, sub] of Object.entries(shape.fields)) checkShapeSanity(sub, `${field}.fields.${name}`, err)
  }
}

// Why: a bad pattern is already reported once by checkShapeSanity; the matcher must not crash on it, and must not add a second,
// misleading "does not match" line for the same mistake (null means "invalid pattern": the caller skips the test).
function safeRegExp(pattern) {
  try {
    return new RegExp(pattern)
  } catch {
    return null
  }
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

// Why: examples must obey the same rules a real request or response would, so this is the matcher the page text promises:
// right type, within limits, every non-optional field present. Unlike the judges (extra response fields pass, 21 section 3.2),
// an unknown field in an EXAMPLE is an error, because in an example it is almost always a typo.
function matchShape(shape, value, field, err) {
  switch (shape.type) {
    case 'string': {
      if (typeof value !== 'string') return err(field, `expected a string, got ${describe(value)}`)
      const len = [...value].length
      if (shape.min_length !== undefined && len < shape.min_length) err(field, `shorter than min_length ${shape.min_length}`)
      if (shape.max_length !== undefined && len > shape.max_length) err(field, `longer than max_length ${shape.max_length}`)
      const re = shape.pattern === undefined ? null : safeRegExp(shape.pattern)
      if (re && !re.test(value)) err(field, `does not match pattern ${shape.pattern}`)
      if (shape.enum !== undefined && !shape.enum.includes(value)) err(field, `not one of: ${shape.enum.join(', ')}`)
      return
    }
    case 'integer':
    case 'number': {
      const ok = shape.type === 'integer' ? Number.isInteger(value) : typeof value === 'number' && Number.isFinite(value)
      if (!ok) return err(field, `expected ${shape.type === 'integer' ? 'an integer' : 'a number'}, got ${describe(value)}`)
      if (shape.min !== undefined && value < shape.min) err(field, `below min ${shape.min}`)
      if (shape.max !== undefined && value > shape.max) err(field, `above max ${shape.max}`)
      return
    }
    case 'boolean':
      if (typeof value !== 'boolean') err(field, `expected a boolean, got ${describe(value)}`)
      return
    case 'null':
      if (value !== null) err(field, `expected null, got ${describe(value)}`)
      return
    case 'list': {
      if (!Array.isArray(value)) return err(field, `expected a list, got ${describe(value)}`)
      if (shape.min_items !== undefined && value.length < shape.min_items) err(field, `fewer than min_items ${shape.min_items}`)
      if (shape.max_items !== undefined && value.length > shape.max_items) err(field, `more than max_items ${shape.max_items}`)
      value.forEach((item, i) => matchShape(shape.items, item, `${field}[${i}]`, err))
      return
    }
    case 'object': {
      if (!isPlainObject(value)) return err(field, `expected an object, got ${describe(value)}`)
      for (const [name, sub] of Object.entries(shape.fields)) {
        if (value[name] === undefined) {
          if (!sub.optional) err(`${field}.${name}`, 'required field is missing')
        } else matchShape(sub, value[name], `${field}.${name}`, err)
      }
      for (const name of Object.keys(value)) {
        if (!(name in shape.fields)) err(`${field}.${name}`, 'field is not in the shape')
      }
      return
    }
    default:
      return err(field, `unknown shape type ${shape.type}`)
  }
}

// Why: "expected a string, got number" is clearer than "invalid"; kept tiny because it only feeds messages.
function describe(v) {
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'a list'
  return typeof v
}

// ---- cross-field checks --------------------------------------------------------------------------------------------

// Why: the {name} placeholders of a path are the path parameters FastAPI will read, so they must be exactly the declared ones.
function placeholders(pathTemplate) {
  return [...pathTemplate.matchAll(/\{([^}]*)\}/g)].map((m) => m[1])
}

// Why: example request values are checked per place (path, query, body) with the same matcher as responses, so one rule of
// "what is valid" covers the whole example.
function checkExample(ep, ex, field, err) {
  const req = ep.request
  const exReq = ex.request
  const checkParams = (declared, given, place) => {
    declared = declared || {}
    given = given || {}
    for (const [name, shape] of Object.entries(declared)) {
      if (given[name] === undefined) {
        if (!shape.optional) err(`${field}.request.${place}.${name}`, 'required parameter is missing from the example')
      } else matchShape(shape, given[name], `${field}.request.${place}.${name}`, err)
    }
    for (const name of Object.keys(given)) {
      if (!(name in declared)) err(`${field}.request.${place}.${name}`, 'parameter is not declared in request')
    }
  }
  checkParams(req.path_params, exReq.path, 'path')
  checkParams(req.query, exReq.query, 'query')

  if (req.body === undefined) {
    if (exReq.body !== undefined) err(`${field}.request.body`, 'example has a body but the request declares none')
  } else if (exReq.body === undefined) {
    if (!req.body.optional) err(`${field}.request.body`, 'request body is required but the example has none')
  } else matchShape(req.body, exReq.body, `${field}.request.body`, err)

  const { status, body } = ex.response
  if (status === ep.response.status) {
    if (ep.response.body === undefined) {
      if (body !== undefined) err(`${field}.response.body`, 'example has a body but the response declares none')
    } else if (body === undefined) err(`${field}.response.body`, 'success response needs a body')
    else matchShape(ep.response.body, body, `${field}.response.body`, err)
    return
  }
  // an error example must be one of the listed errors and carry exactly { "error": code }
  const bodyCode = isPlainObject(body) ? body.error : undefined
  const listed = ep.errors.find((e) => e.status === status && e.code === bodyCode)
  if (!listed) {
    err(`${field}.response`, `status ${status} with error ${JSON.stringify(bodyCode)} is not the success response nor a listed error`)
  } else if (Object.keys(body).length !== 1) {
    err(`${field}.response.body`, 'an error body must be exactly { "error": "<code>" }')
  }
}

// Why: only runs on a document that already passed the schema, so every access below is safe; one function per concern keeps
// each message pointing at the field the author must change.
function checkSemantics(doc, dirName, err) {
  if (doc.slug !== dirName) err('slug', `must equal the folder name "${dirName}", got "${doc.slug}"`)

  // callers: unique ids; every endpoint caller exists; no caller is left without an endpoint
  const callerIds = new Set()
  doc.callers.forEach((c, i) => {
    if (callerIds.has(c.id)) err(`callers[${i}].id`, `duplicate caller id "${c.id}"`)
    callerIds.add(c.id)
  })
  const usedCallers = new Set()

  const seenPaths = new Map()
  let shareSum = 0
  doc.endpoints.forEach((ep, i) => {
    const at = `endpoints[${i}]`
    const key = `${ep.method} ${ep.path}`
    if (seenPaths.has(key)) err(`${at}.path`, `duplicate endpoint "${key}" (also endpoints[${seenPaths.get(key)}])`)
    seenPaths.set(key, i)

    ep.called_by.forEach((c, j) => {
      usedCallers.add(c)
      if (!callerIds.has(c)) err(`${at}.called_by[${j}]`, `caller "${c}" is not listed in callers`)
    })

    shareSum += ep.traffic_share

    // path parameters: declared exactly where the path has a placeholder, and never optional (a route cannot omit a path segment)
    const holes = placeholders(ep.path)
    const declared = Object.keys(ep.request.path_params || {})
    if (new Set(holes).size !== holes.length) err(`${at}.path`, 'the same {placeholder} appears twice')
    for (const h of holes) if (!declared.includes(h)) err(`${at}.request.path_params`, `path has {${h}} but it is not declared`)
    for (const d of declared) {
      if (!holes.includes(d)) err(`${at}.request.path_params.${d}`, `declared but the path has no {${d}}`)
      if (ep.request.path_params[d].optional) err(`${at}.request.path_params.${d}`, 'a path parameter cannot be optional')
    }
    for (const q of Object.keys(ep.request.query || {})) {
      if (declared.includes(q)) err(`${at}.request.query.${q}`, 'same name as a path parameter')
    }
    if (ep.method === 'GET' && ep.request.body !== undefined) err(`${at}.request.body`, 'a GET request has no body')

    // shapes: contradictory limits and bad regular expressions
    for (const place of ['path_params', 'query']) {
      for (const [name, shape] of Object.entries(ep.request[place] || {})) checkShapeSanity(shape, `${at}.request.${place}.${name}`, err)
    }
    if (ep.request.body) checkShapeSanity(ep.request.body, `${at}.request.body`, err)
    if (ep.response.body) checkShapeSanity(ep.response.body, `${at}.response.body`, err)

    // errors: one status per code, and no code listed twice (a code is what the LLD judge compares)
    const codes = new Map()
    ep.errors.forEach((e, j) => {
      if (codes.has(e.code)) err(`${at}.errors[${j}].code`, `error code "${e.code}" is listed twice (status ${codes.get(e.code)} and ${e.status})`)
      codes.set(e.code, e.status)
    })

    // examples: every one matches the shapes, and at least one shows the success response
    ep.examples.forEach((ex, j) => checkExample(ep, ex, `${at}.examples[${j}]`, err))
    if (!ep.examples.some((ex) => ex.response.status === ep.response.status)) {
      err(`${at}.examples`, `no example shows the success response (status ${ep.response.status})`)
    }
  })

  if (Math.abs(shareSum - 1) > SHARE_EPSILON) err('endpoints[*].traffic_share', `shares must sum to 1, they sum to ${+shareSum.toFixed(9)}`)
  doc.callers.forEach((c, i) => {
    if (!usedCallers.has(c.id)) err(`callers[${i}].id`, `caller "${c.id}" is not called_by any endpoint`)
  })

  const names = new Set()
  doc.data.entities.forEach((e, i) => {
    if (names.has(e.name)) err(`data.entities[${i}].name`, `duplicate entity "${e.name}"`)
    names.add(e.name)
  })
  if (doc.key_skew.top_share < doc.key_skew.top_fraction) {
    err('key_skew.top_share', 'is less than top_fraction: skew cannot be flatter than uniform')
  }
}

// ---- running it ----------------------------------------------------------------------------------------------------

// Why: returns lines instead of printing, so the tests can assert on exact messages and the CLI stays a thin wrapper.
function checkProblemFile(file, validate, cwd = process.cwd()) {
  const shown = path.relative(cwd, file) || file
  const lines = []
  const err = (field, msg) => lines.push(`${shown}: ${field}: ${msg}`)

  let doc
  try {
    doc = YAML.parse(fs.readFileSync(file, 'utf8'), { uniqueKeys: true })
  } catch (e) {
    // a YAML syntax error or a duplicate key; the first message line is the useful one
    err('(file)', `YAML error: ${String(e.message).split('\n')[0]}`)
    return lines
  }
  if (!validate(doc)) {
    for (const [field, msg] of schemaMessages(validate.errors)) err(field, msg)
    return lines // semantic checks assume a valid shape
  }
  checkSemantics(doc, path.basename(path.dirname(file)), err)
  return lines
}

// Why: every folder under problems2 is a problem, so a folder without problem.yaml is an error, not a silent skip.
// A missing root is fine (no problem published yet), so CI passes on a repository that has none.
function checkProblems(root = DEFAULT_ROOT, cwd = process.cwd()) {
  const schemaFile = path.join(root, SCHEMA_NAME)
  const errors = []
  if (!fs.existsSync(root)) return { errors, checked: 0 }
  if (!fs.existsSync(schemaFile)) return { errors: [`${path.relative(cwd, schemaFile)}: (file): schema file is missing`], checked: 0 }
  const validate = compileSchema(schemaFile)
  const dirs = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => d.name)
    .sort()
  for (const dir of dirs) {
    const file = path.join(root, dir, 'problem.yaml')
    if (!fs.existsSync(file)) errors.push(`${path.relative(cwd, file)}: (file): problem.yaml is missing`)
    else errors.push(...checkProblemFile(file, validate, cwd))
  }
  return { errors, checked: dirs.length }
}

// Why: only when run as a command; tests require this file for checkProblems without exiting the test process.
function main() {
  const root = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_ROOT
  const { errors, checked } = checkProblems(root)
  for (const line of errors) console.error(line)
  if (errors.length) {
    console.error(`check-problem: ${errors.length} error(s) in ${checked} problem(s)`)
    process.exit(1)
  }
  console.log(`check-problem: ${checked} problem(s) ok`)
}

if (require.main === module) main()

module.exports = { checkProblems, checkProblemFile, compileSchema, matchShape }
