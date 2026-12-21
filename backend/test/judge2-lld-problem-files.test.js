// tests: the LLD judge's problem files checker (plan phase L2, 23-LLD-JUDGE-PLAN.md sections 7 and 8).
// Why these tests: the checker is the only thing between a mistyped test row and a wrong verdict for a reader, so the
// real URL shortener folder must pass and every rule must be shown to fail on a small broken copy of it.
// Fixtures are inline: each test copies the real folder to a temporary root and changes one thing, so a fixture never
// drifts from the files it is meant to break.
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { checkProblemFiles, findEndpoint } = require('../judge2/lld/load/problemFiles')

const REAL_ROOT = path.join(__dirname, '..', '..', 'content', 'problems2')
const SLUG = 'url-shortener'

// A copy of the real problem (problem.yaml and lld/ only, never hld/) under a fresh temporary root.
// Why a copy per test: tests run in parallel and each one breaks a different thing.
function copyProblem() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lld-files-'))
  const dest = path.join(root, SLUG)
  fs.mkdirSync(dest)
  fs.copyFileSync(path.join(REAL_ROOT, SLUG, 'problem.yaml'), path.join(dest, 'problem.yaml'))
  fs.cpSync(path.join(REAL_ROOT, SLUG, 'lld'), path.join(dest, 'lld'), { recursive: true })
  return { root, lld: path.join(dest, 'lld') }
}

// Replaces one exact piece of a file. Why it asserts: a fixture whose edit silently missed would test nothing.
function edit(file, from, to) {
  const text = fs.readFileSync(file, 'utf8')
  assert.ok(text.includes(from), `fixture edit not found in ${path.basename(file)}: ${from}`)
  fs.writeFileSync(file, text.replace(from, to))
}

// Runs the checker on a broken copy and returns its errors as "file:line: message" lines, for readable asserts.
function errorsAfter(change) {
  const { root, lld } = copyProblem()
  try {
    change(lld)
    return checkProblemFiles(SLUG, { root }).errors.map((e) => `${e.file}${e.line ? `:${e.line}` : ''}: ${e.message}`)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

// Why one helper: each rule's test asserts that some error line contains the expected words, and shows all on failure.
function assertError(errors, ...parts) {
  assert.ok(errors.some((e) => parts.every((p) => e.includes(p))), `no error with ${JSON.stringify(parts)} in:\n${errors.join('\n')}`)
}

const visible = (lld) => path.join(lld, 'tests.visible.yaml')
const hidden = (lld) => path.join(lld, 'tests.hidden.yaml')

// Why: L2's "done when" (23 section 11): the URL shortener's lld/ folder passes the checker, with every example and
// invariant of 23 section 7.2 present.
test('the URL shortener lld/ folder passes the checker', () => {
  const { errors, tests, lld } = checkProblemFiles(SLUG, { root: REAL_ROOT })
  assert.deepStrictEqual(errors, [])
  assert.strictEqual(tests.length, 8)
  assert.deepStrictEqual(tests.map((t) => t.kind), ['example', 'example', 'example', 'example', 'example', 'example', 'race', 'invariant'])
  assert.strictEqual(lld.tests_version, 1)
})

// Why: the 23 section 7.2 list must be covered with the description's exact error codes, not near-synonyms.
test('the URL shortener tests use every error code that 23 section 7.2 names', () => {
  const { tests } = checkProblemFiles(SLUG, { root: REAL_ROOT })
  const codes = new Set(JSON.stringify(tests).match(/"error":"[a-z_]+"/g))
  for (const code of ['not_found', 'alias_taken', 'gone', 'invalid_url']) assert.ok(codes.has(`"error":"${code}"`), code)
})

// Why: a misspelt key in a step would silently send a different request; the error must name the key and its line.
test('schema: an unknown key in a step is refused with its line', () => {
  const errors = errorsAfter((lld) => edit(visible(lld), '    - send: GET /links/zzzz99\n      expect:', '    - send: GET /links/zzzz99\n      exepct:'))
  const line = fs.readFileSync(path.join(REAL_ROOT, SLUG, 'lld', 'tests.visible.yaml'), 'utf8').split('\n')
    .findIndex((l) => l.includes('send: GET /links/zzzz99')) + 2
  assertError(errors, `tests.visible.yaml:${line}:`, '"exepct" is not allowed here')
})

// Why: a step that is none of the three kinds must say so, not list why it is not each of them.
test('schema: a step that is not a send, advance or at_once is refused', () => {
  const errors = errorsAfter((lld) => edit(visible(lld), '    - advance: 1d\n    - advance: 61s\n    - send: GET', '    - wait: 1d\n    - advance: 61s\n    - send: GET'))
  assertError(errors, 'tests.visible.yaml', 'a step is a send, an advance or an at_once')
})

// Why: the clock counts whole milliseconds, so a fractional or unit-less advance must fail before it drifts a run.
test('schema: an advance must be a whole number with a unit', () => {
  const errors = errorsAfter((lld) => edit(visible(lld), '    - advance: 61s\n    - send: GET /links/$code', '    - advance: 1.5s\n    - send: GET /links/$code'))
  assertError(errors, 'tests.visible.yaml', 'advance', 'must match pattern')
})

// Why: a race without an at_once step and an invariant without a check would quietly run as plain examples.
test('schema: a race needs an at_once step and a check, an invariant needs a check', () => {
  const errors = errorsAfter((lld) => {
    edit(visible(lld), '  kind: example\n  catches: [wrong/in-memory-links]\n', '  kind: race\n  catches: [wrong/in-memory-links]\n')
    edit(hidden(lld), '  check: { name: distinct, params: { values: ["$a", "$b"] } }\n', '')
  })
  assertError(errors, 'tests.visible.yaml:', 'a race needs an at_once step')
  assertError(errors, 'tests.visible.yaml:', '"check" is required')
  assertError(errors, 'tests.hidden.yaml:', '"check" is required')
})

// Why: expect and expect_any together would leave it unclear which one the runner uses.
test('schema: a send has expect or expect_any, not both', () => {
  const errors = errorsAfter((lld) => edit(hidden(lld), '          body: { url: "https://ubereats.example/offers/sale-a", alias: sale }\n',
    '          body: { url: "https://ubereats.example/offers/sale-a", alias: sale }\n          expect: { status: 201 }\n'))
  assertError(errors, 'tests.hidden.yaml', 'either expect or expect_any')
})

// Why: a broken YAML file must give its line, not a stack trace.
test('a YAML syntax error is reported with its line', () => {
  const errors = errorsAfter((lld) => edit(path.join(lld, 'lld.yaml'), 'seed: 1\n', 'seed: [1\n'))
  assertError(errors, 'lld/lld.yaml:', 'lld.yaml')
  assert.ok(errors.every((e) => /:\d+: /.test(e) || !e.includes('lld.yaml')), errors.join('\n'))
})

// Why: a duplicated key silently drops the first value in most parsers, which hides a copy-paste mistake.
test('a duplicated YAML key is refused', () => {
  const errors = errorsAfter((lld) => edit(path.join(lld, 'lld.yaml'), 'seed: 1\n', 'seed: 1\nseed: 2\n'))
  assertError(errors, 'lld/lld.yaml', 'unique')
})

// Why: lld.yaml decides the tests version every result records; a missing one must fail.
test('lld.yaml: tests_version is required', () => {
  const errors = errorsAfter((lld) => edit(path.join(lld, 'lld.yaml'), 'tests_version: 1\n', ''))
  assertError(errors, 'lld/lld.yaml', '"tests_version" is required')
})

// Why: settings or skips for a generic test that does not exist would never be used, and a test both set and
// skipped means one of the two is a leftover.
test('lld.yaml: generic settings and skips name real generic tests, once', () => {
  const errors = errorsAfter((lld) => edit(path.join(lld, 'lld.yaml'), '  skips: []\n',
    '    L-G99: { n: 1 }\n  skips:\n    - { test: L-G11, reason: "no queues in this problem at all" }\n'))
  assertError(errors, 'lld/lld.yaml:', 'L-G99 is not a generic test')
  assertError(errors, 'lld/lld.yaml:', 'L-G11 has settings and is skipped')
})

// Why: a skip without a real reason hides a judge bug as "not applicable" (23 section 8, rule 2).
test('lld.yaml: a skip needs a reason', () => {
  const errors = errorsAfter((lld) => edit(path.join(lld, 'lld.yaml'), '  skips: []\n', '  skips:\n    - { test: L-G07, reason: short }\n'))
  assertError(errors, 'lld/lld.yaml:', 'generic.skips.0.reason', 'must NOT have fewer than 10 characters')
})

// Why: tests written for a newer description than the one on disk are a copy-paste mistake.
test('lld.yaml: problem_version may not be newer than problem.yaml', () => {
  const errors = errorsAfter((lld) => edit(path.join(lld, 'lld.yaml'), 'problem_version: 1\n', 'problem_version: 2\n'))
  assertError(errors, 'lld/lld.yaml:', 'problem_version: is 2 but problem.yaml is version 1')
})

// Why: ids are unique across both files, since a test may move from hidden to visible.
test('ids: an id used in both files is refused', () => {
  const errors = errorsAfter((lld) => edit(hidden(lld), '- id: L-S-us-08\n', '- id: L-S-us-01\n'))
  assertError(errors, 'tests.hidden.yaml:', 'L-S-us-01: id is also used in url-shortener/lld/tests.visible.yaml')
})

// Why: "never reused" (23 section 7): a retired test is a tombstone and its number cannot be given to a new test.
test('ids: a retired id is never reused', () => {
  const errors = errorsAfter((lld) => {
    edit(visible(lld), '- id: L-S-us-02\n', '- id: L-S-us-02\n  retired: 2026-12-01\n')
    edit(hidden(lld), '- id: L-S-us-08\n', '- id: L-S-us-02\n')
  })
  assertError(errors, 'tests.hidden.yaml:', 'L-S-us-02: id was retired on 2026-12-01', 'never reused')
})

// Why: a retired test does not run, so it no longer needs a witness, and its wrong design may go with it.
test('ids: a retired test needs no live witness', () => {
  const errors = errorsAfter((lld) => {
    edit(visible(lld), '- id: L-S-us-02\n', '- id: L-S-us-02\n  retired: 2026-12-01\n')
    fs.rmSync(path.join(lld, 'designs', 'wrong', 'missing-row-crash'), { recursive: true })
  })
  assert.deepStrictEqual(errors, [])
})

// Why: the ids of one problem share its short slug; another prefix is a test copied from another problem.
test('ids: every test of a problem has the same short slug', () => {
  const errors = errorsAfter((lld) => edit(hidden(lld), '- id: L-S-us-08\n', '- id: L-S-ue-08\n'))
  assertError(errors, 'tests.hidden.yaml:', 'L-S-ue-08: the other tests of this problem are L-S-us-NN')
})

// Why: 23 section 8, rule 1: every test names a wrong design that exists and fails it.
test('catches: a witness must be a folder in designs/wrong', () => {
  const errors = errorsAfter((lld) => edit(visible(lld), 'catches: [wrong/missing-row-crash]', 'catches: [wrong/missing-row-crsh]'))
  assertError(errors, 'tests.visible.yaml:', 'catches wrong/missing-row-crsh, but there is no folder designs/wrong/missing-row-crsh')
})

// Why: the same rule from the other side: a wrong design that no test fails shows a mistake the tests miss.
test('catches: every wrong design is caught by a test', () => {
  const errors = errorsAfter((lld) => fs.cpSync(path.join(lld, 'designs', 'wrong', 'no-url-validation'), path.join(lld, 'designs', 'wrong', 'nobody-catches-me'), { recursive: true }))
  assertError(errors, 'designs/wrong/nobody-catches-me/', 'no active test catches this wrong design')
})

// Why: 21 section 7.3: at least three different correct designs prove the judge forces no single answer.
test('designs: at least three correct designs', () => {
  const errors = errorsAfter((lld) => fs.rmSync(path.join(lld, 'designs', 'correct', 'sql-on-conflict'), { recursive: true }))
  assertError(errors, 'designs/correct/', 'has 2 designs; at least 3')
})

// Why: a design is the reader's files plus a README; anything else would not be a workspace a reader could write.
test('designs: each folder has a README, code, and only the reader\'s kinds of file', () => {
  const errors = errorsAfter((lld) => {
    const dir = path.join(lld, 'designs', 'correct', 'sql-unique-catch')
    fs.rmSync(path.join(dir, 'README'))
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'x')
  })
  assertError(errors, 'designs/correct/sql-unique-catch/', 'has no README')
  assertError(errors, 'designs/correct/sql-unique-catch/notes.txt', 'is not a reader\'s file')
})

// Why: the race and random tests compare with the behaviour model, so it must be there.
test('model.py is required', () => {
  const errors = errorsAfter((lld) => fs.rmSync(path.join(lld, 'model.py')))
  assertError(errors, 'lld/model.py', 'is missing')
})

// Why: a test of an endpoint that does not exist would only ever see main.py's 404.
test('endpoints: a send names an endpoint of problem.yaml', () => {
  const errors = errorsAfter((lld) => edit(visible(lld), '    - send: GET /links/zzzz99\n', '    - send: GET /link/zzzz99\n'))
  assertError(errors, 'tests.visible.yaml:', 'no endpoint GET /link/zzzz99 in problem.yaml (it has GET /links/{code}, POST /links)')
})

// Why: a wrong method on a real path is the same mistake; the method is part of the endpoint.
test('endpoints: the method is part of the endpoint', () => {
  const errors = errorsAfter((lld) => edit(visible(lld), '    - send: GET /links/zzzz99\n', '    - send: DELETE /links/zzzz99\n'))
  assertError(errors, 'tests.visible.yaml:', 'no endpoint DELETE /links/zzzz99')
})

// Why: a status the description never gives cannot be what a correct design answers.
test('endpoints: an expected status is the success status or a listed error', () => {
  const errors = errorsAfter((lld) => edit(visible(lld), '      expect: { status: 404, body: { error: not_found } }', '      expect: { status: 409, body: { error: not_found } }'))
  assertError(errors, 'tests.visible.yaml:', 'GET /links/{code} never answers 409 (problem.yaml lists 200, 400, 404, 410)')
})

// Why: an error code must be exactly one problem.yaml lists with that status (alias_used is not alias_taken).
test('endpoints: an error code is listed with its status', () => {
  const errors = errorsAfter((lld) => edit(visible(lld), '      expect: { status: 409, body: { error: alias_taken } }', '      expect: { status: 409, body: { error: alias_used } }'))
  assertError(errors, 'tests.visible.yaml:', 'POST /links has no 409 error "alias_used" (problem.yaml lists alias_taken)')
})

// Why: 21 section 3.2: error bodies are always {error: <code>}.
test('endpoints: an error response body is {error: <code>}', () => {
  const errors = errorsAfter((lld) => edit(visible(lld), '      expect: { status: 404, body: { error: not_found } }', '      expect: { status: 404, body: { detail: not_found } }'))
  assertError(errors, 'tests.visible.yaml:', 'an error response is {error: <code>}')
})

// Why: a misspelt body field (expires_days) would be dropped or refused by main.py and the test would test nothing.
test('endpoints: body and response fields exist in the description', () => {
  const errors = errorsAfter((lld) => {
    edit(visible(lld), 'body: { url: "https://ubereats.example/offers/weekend", expires_in_days: 1 }', 'body: { url: "https://ubereats.example/offers/weekend", expires_days: 1 }')
    edit(visible(lld), 'expires_at: "$expires_at" }', 'expiry: "$expires_at" }')
  })
  assertError(errors, 'tests.visible.yaml:', 'POST /links has no body field "expires_days"')
  assertError(errors, 'tests.visible.yaml:', 'POST /links has no response field "expiry"')
})

// Why: an open takes no body in problem.yaml, so a body there is a mistake in the test.
test('endpoints: a body on an endpoint that takes none is refused', () => {
  const errors = errorsAfter((lld) => edit(visible(lld), '    - send: GET /links/zzzz99\n', '    - send: GET /links/zzzz99\n      body: { url: x }\n'))
  assertError(errors, 'tests.visible.yaml:', 'GET /links/{code} takes no body')
})

// Why: a capture used before any step captured it would send the literal text "$code".
test('captures: a capture is defined before it is used', () => {
  const errors = errorsAfter((lld) => edit(visible(lld), '    - send: GET /links/$code\n      expect: { status: 200, body: { code: "$code", url: "https://ubereats.example/offers/flash-sale" } }',
    '    - send: GET /links/$kode\n      expect: { status: 200, body: { code: "$code", url: "https://ubereats.example/offers/flash-sale" } }'))
  assertError(errors, 'tests.visible.yaml:', 'L-S-us-01: "$kode" is used before a step captures it')
})

// Why: in a race either outcome may happen, so a value captured by one of them would be undefined after the other.
test('captures: no capture inside at_once or expect_any', () => {
  const errors = errorsAfter((lld) => edit(hidden(lld), '            - { status: 201, body: { code: sale, url: "https://ubereats.example/offers/sale-a" } }',
    '            - { status: 201, body: { code: "$won", url: "https://ubereats.example/offers/sale-a" } }'))
  assertError(errors, 'tests.hidden.yaml:', '"$won" cannot be captured inside at_once or expect_any')
})

// Why: a check's parameters may name captures; one that no step captured would make the check compare nothing.
test('captures: a check names only captured values', () => {
  const errors = errorsAfter((lld) => edit(hidden(lld), 'params: { values: ["$a", "$b"] }', 'params: { values: ["$a", "$c"] }'))
  assertError(errors, 'tests.hidden.yaml:', 'the check uses "$c", which no step captures')
})

// Why: '/links/special' must match a literal endpoint before a template one, as routes do (24-FORMATS.md 14.2).
test('findEndpoint prefers literal segments over templates', () => {
  const eps = [
    { method: 'GET', path: '/links/{code}', segments: ['links', '{code}'] },
    { method: 'GET', path: '/links/special', segments: ['links', 'special'] },
  ]
  assert.strictEqual(findEndpoint(eps, 'GET', '/links/special').path, '/links/special')
  assert.strictEqual(findEndpoint(eps, 'GET', '/links/abc').path, '/links/{code}')
  assert.strictEqual(findEndpoint(eps, 'GET', '/links/abc/x'), null)
})
