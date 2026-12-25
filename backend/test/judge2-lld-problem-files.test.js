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
const { checkProblemFiles, findEndpoint, main } = require('../judge2/lld/load/problemFiles')
const { getPythonRuntime, runWorld, sqlPart, cachePart } = require('./judge2LldKit')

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
  assert.strictEqual(tests.length, 9)
  assert.deepStrictEqual(tests.map((t) => t.kind), ['example', 'example', 'example', 'example', 'example', 'example', 'example', 'race', 'invariant'])
  assert.strictEqual(lld.tests_version, 6)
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
// Why: an endpoint with no sample request, or a path field no record keeps, would be measured with no costs
test('lld.yaml: the sample workload covers every endpoint and keeps what paths need', () => {
  assertError(errorsAfter((lld) => edit(path.join(lld, 'lld.yaml'), '"GET /links/{code}": [{}]', '"GET /gone": [{}]')), 'lld/lld.yaml', 'no requests for GET /links/{code}')
  assertError(errorsAfter((lld) => edit(path.join(lld, 'lld.yaml'), 'keep: [code]', 'keep: [url]')), 'lld/lld.yaml', 'keep must hold code')
  // a path's value may also be written out or kept by the request's own set-up (#210), and a set-up is checked like any request
  const swap = (to) => errorsAfter((lld) => { edit(path.join(lld, 'lld.yaml'), '"GET /links/{code}": [{}]', `"GET /links/{code}": [${to}]`); edit(path.join(lld, 'lld.yaml'), 'keep: [code]', 'keep: [url]') })
  assertError(swap('{ before: [{ send: GET /gone }] }'), 'lld/lld.yaml', 'GET /gone is not an endpoint')
  assertError(swap('{ before: [{ send: "GET /links/{slug}" }] }'), 'lld/lld.yaml', 'nothing fills slug')
  for (const ok of ['{ paths: { code: "a{n}" } }', '{ before: [{ send: POST /links, keep: [code] }] }']) {
    assert.ok(!swap(ok).some((e) => /keep must hold/.test(JSON.stringify(e))), ok)
  }
})

test('lld.yaml: tests_version is required', () => {
  const errors = errorsAfter((lld) => edit(path.join(lld, 'lld.yaml'), 'tests_version: 6\n', ''))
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

// Why (PR #163 review): a bad settings key must be named, with its own line, not reported as a pattern on the map.
test('lld.yaml: a bad generic settings key is named', () => {
  const errors = errorsAfter((lld) => edit(path.join(lld, 'lld.yaml'), '  skips: []\n', '    L-G1x: { n: 1 }\n  skips: []\n'))
  const line = fs.readFileSync(path.join(REAL_ROOT, SLUG, 'lld', 'lld.yaml'), 'utf8').split('\n').findIndex((l) => l === '  skips: []') + 1
  assertError(errors, `lld/lld.yaml:${line}: generic.settings.L-G1x: not a generic test id (L-G01 to L-G15l)`)
})

// Why: a skip without a real reason hides a judge bug as "not applicable" (23 section 8, rule 2).
test('lld.yaml: a skip needs a reason', () => {
  const errors = errorsAfter((lld) => edit(path.join(lld, 'lld.yaml'), '  skips: []\n', '  skips:\n    - { test: L-G07, reason: short }\n'))
  assertError(errors, 'lld/lld.yaml:', 'generic.skips.0.reason', 'must NOT have fewer than 10 characters')
})

// Why: tests written for a newer description than the one on disk are a copy-paste mistake.
test('lld.yaml: problem_version may not be newer than problem.yaml', () => {
  const errors = errorsAfter((lld) => edit(path.join(lld, 'lld.yaml'), 'problem_version: 2\n', 'problem_version: 3\n'))
  assertError(errors, 'lld/lld.yaml:', 'problem_version: is 3 but problem.yaml is version 2')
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
  assertError(errors, 'tests.hidden.yaml:', "L-S-ue-08: this problem's ids start with L-S-us- (short in lld.yaml)")
})

// Why (PR #163 review): the prefix comes from lld.yaml, not from a majority of the tests, so when most tests carry
// the wrong prefix they are the ones refused, and no answer depends on file order or counts.
test('ids: the expected prefix is lld.yaml short, and short is required', () => {
  const errors = errorsAfter((lld) => edit(path.join(lld, 'lld.yaml'), 'short: us\n', 'short: ux\n'))
  assert.strictEqual(errors.filter((e) => e.includes("this problem's ids start with L-S-ux-")).length, 9, errors.join('\n'))
  const missing = errorsAfter((lld) => edit(path.join(lld, 'lld.yaml'), 'short: us\n', ''))
  assertError(missing, 'lld/lld.yaml', '"short" is required')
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
  // Why all but two removed: two left is one too few, however many correct designs there are
  const errors = errorsAfter((lld) => {
    const dir = path.join(lld, 'designs', 'correct')
    for (const d of fs.readdirSync(dir).slice(2)) fs.rmSync(path.join(dir, d), { recursive: true })
  })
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

// Why (PR #163 review): the schema makes an expect's body optional, so "status 404" alone is a valid expectation.
test('endpoints: an error expect may give only its status', () => {
  const errors = errorsAfter((lld) => edit(visible(lld), '      expect: { status: 404, body: { error: not_found } }', '      expect: { status: 404 }'))
  assert.deepStrictEqual(errors, [])
})

// Why (PR #163 review): main.py refuses a path segment that breaks problem.yaml's path_params with the endpoint's 400
// before a design runs, so a literal like "zz9" expecting 404 would fail every correct design.
test('endpoints: a literal path segment must satisfy path_params, or the step must expect the 400', () => {
  const send = '    - send: GET /links/zzzz99\n      expect: { status: 404, body: { error: not_found } }'
  const short = errorsAfter((lld) => edit(visible(lld), send, send.replace('zzzz99', 'zz9')))
  assertError(short, 'tests.visible.yaml:', 'path parameter code "zz9" is shorter than min_length 4', 'answers 400 invalid_code')
  const long = errorsAfter((lld) => edit(visible(lld), send, send.replace('zzzz99', 'z'.repeat(17))))
  assertError(long, 'tests.visible.yaml:', 'is longer than max_length 16')
  const pattern = errorsAfter((lld) => edit(visible(lld), send, send.replace('zzzz99', 'zz_99')))
  assertError(pattern, 'tests.visible.yaml:', '"zz_99" does not match pattern ^[A-Za-z0-9]+$')
  const fine = errorsAfter((lld) => edit(visible(lld), send, '    - send: GET /links/zz9\n      expect: { status: 400, body: { error: invalid_code } }'))
  assert.deepStrictEqual(fine, [])
})

// Why (PR #163 review): problem.yaml is not schema-checked here, so a broken endpoint list must be reported with its
// file and line, never crash the checker.
test('problem.yaml: malformed endpoints are reported, not a crash', () => {
  const problemText = fs.readFileSync(path.join(REAL_ROOT, SLUG, 'problem.yaml'), 'utf8')
  const noPath = errorsAfter((lld) => edit(path.join(lld, '..', 'problem.yaml'), '    path: /links\n', ''))
  const line = problemText.split('\n').findIndex((l) => l.includes('- title: Create a link')) + 1
  assertError(noPath, `url-shortener/problem.yaml:${line}: endpoints.1: an endpoint needs a path`)
  const notList = errorsAfter((lld) => edit(path.join(lld, '..', 'problem.yaml'), 'endpoints:\n', 'endpoints: { a: 1 }\nold_endpoints:\n'))
  assertError(notList, 'url-shortener/problem.yaml:', 'endpoints: must be a list of endpoints')
})

// Why (PR #163 review): CI runs `--all`, so every problem with an lld/ folder is checked and one without is skipped.
test('CLI: --all checks every problem that has an lld/ folder', () => {
  const { root, lld } = copyProblem()
  try {
    fs.mkdirSync(path.join(root, 'no-lld-yet'))
    const lines = []
    assert.strictEqual(main(['--all'], { root, log: (l) => lines.push(l) }), 0)
    assert.deepStrictEqual(lines, ['url-shortener: lld/ files OK (9 tests)'])
    fs.rmSync(path.join(lld, 'model.py'))
    assert.strictEqual(main(['--all'], { root, log: () => {} }), 1)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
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

// ---- model.py and the correct designs (PR #163 review) -------------------------------------------------------------

const LLD_DIR = path.join(REAL_ROOT, SLUG, 'lld')

// Runs Python against a fresh Model loaded from the real model.py. Why evalTrusted: the model is our own code, not a
// reader's, and only uses the standard library.
async function withModel(body) {
  const rt = await getPythonRuntime()
  return rt.evalTrusted(`
from datetime import datetime, timezone
src = ${JSON.stringify(fs.readFileSync(path.join(LLD_DIR, 'model.py'), 'utf8'))}
ns = {"__name__": "model"}
exec(compile(src, "model.py", "exec"), ns)
Model = ns["Model"]
T0 = 1_800_000_000_000
DAY = 86_400_000
URL = "https://ubereats.example/offers/diwali"
def iso(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).isoformat()
def create(model, at, body, response):
    return model.observe("POST", "/links", body, at, at, response)
${body}`)
}

// Why: inside the second around a link's expiry the design's own stored instant decides, so a create of its alias may
// honestly answer 409 or 201 there, exactly as an open may answer 200 or 410; outside that second only one is right.
test('model: an alias near its old link\'s expiry may be refused or taken, as opens are', async () => {
  const out = await withModel(`
m = Model()
assert create(m, T0, {"url": URL, "alias": "diwali", "expires_in_days": 1}, (201, {"code": "diwali", "url": URL, "expires_at": iso(T0 + DAY)})) is None
E = T0 + DAY
again = {"url": URL, "alias": "diwali"}
taken = (409, {"error": "alias_taken"})
made = (201, {"code": "diwali", "url": URL})
[create(m.copy(), E - 500, again, made) is None, create(m.copy(), E + 500, again, taken) is None,
 create(m.copy(), E - 2000, again, made) is None, create(m.copy(), E + 2000, again, taken) is None,
 create(m.copy(), E + 2000, again, made) is None]`)
  assert.deepStrictEqual(out, [true, true, false, false, true])
})

// Why: problem.yaml says "no code is ever given to two links", so an alias may not take a code the service picked,
// even after that link expired (only an alias may be taken again).
test('model: an alias never takes a picked code, even once its link expired', async () => {
  const out = await withModel(`
m = Model()
assert create(m, T0, {"url": URL, "expires_in_days": 1}, (201, {"code": "abcd123", "url": URL, "expires_at": iso(T0 + DAY)})) is None
later = T0 + 3 * DAY
body = {"url": URL, "alias": "abcd123"}
[create(m.copy(), later, body, (201, {"code": "abcd123", "url": URL})), create(m.copy(), later, body, (409, {"error": "alias_taken"}))]`)
  assert.match(out[0], /live or picked link: 409 alias_taken/)
  assert.strictEqual(out[1], null)
})

// The three correct designs: for each, its folder, the function that picks a code and the one that takes an alias.
const CORRECT = [
  ['sql-unique-catch', 'insert_picked', 'claim_alias'],
  ['sql-cache-aside', 'insert_picked', 'claim_alias'],
  ['sql-on-conflict', 'take_next_code', 'take_alias'],
]

// Why (PR #163 review): the correct designs must follow the same rule as the model: an expired picked code is never
// taken by an alias, while an expired alias still is. Their own SQL runs on the SQL part; only the web framework names
// (APIRouter, BaseModel, HTTPException), which arrive with L6, are stubbed.
for (const [name, pick, alias] of CORRECT) {
  test(`designs/correct/${name}: an alias takes an expired alias, never an expired picked code`, async () => {
    const dir = path.join(LLD_DIR, 'designs', 'correct', name)
    const server = fs.readFileSync(path.join(dir, 'link_server.py'), 'utf8').replace(
      /^from katta import APIRouter, BaseModel, HTTPException, ((?:UniqueViolation, )?(?:redis, )?sql)$/m,
      (_, keep) => `from katta import ${keep}


class HTTPException(Exception):
    def __init__(self, status_code, detail=None):
        self.status_code = status_code


class BaseModel:
    pass


class APIRouter:
    def get(self, path, **kwargs):
        return lambda fn: fn

    post = get`)
    assert.ok(server.includes('class APIRouter'), 'fixture: the katta import line was not found')
    const app = `
from datetime import UTC, datetime, timedelta
import link_server


def attempt(code, url):
    try:
        link_server.${alias}(code, url, None)
        return "taken"
    except link_server.HTTPException as e:
        return e.status_code


def handle():
    past = datetime.now(UTC) - timedelta(days=1)
    picked = link_server.${pick}("https://ubereats.example/a", past)
    link_server.${alias}("diwali", "https://ubereats.example/b", past)
    return [attempt(picked, "https://ubereats.example/c"), attempt("diwali", "https://ubereats.example/d")]
`
    const parts = [sqlPart('links_db', fs.readFileSync(path.join(dir, 'links_db.sql'), 'utf8'))]
    if (fs.existsSync(path.join(dir, 'link_cache.yaml'))) parts.push(cachePart('link_cache'))
    const { result, trace } = await runWorld({ code: app, parts, extraFiles: { 'link_server.py': server } })
    assert.ok(result.ok, JSON.stringify(result.violations))
    assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
    assert.deepStrictEqual(trace.response, [409, 'taken'])
  })
}

// Why: problem.yaml lets a cache keep a found link until it expires and a refusal for 60 s, so the model must allow an
// old URL just after expiry and a refusal just after a create, and nothing later
test('model: an expired link may open for 60 s, and a refusal may be given for 60 s after it was true', async () => {
  const out = await withModel(`
m = Model()
def open_(model, at, response, code="diwali"):
    return model.observe("GET", "/links/" + code, None, at, at, response) is None
assert open_(m, T0, (404, {"error": "not_found"}))
assert create(m, T0 + 10, {"url": URL, "alias": "diwali", "expires_in_days": 1}, (201, {"code": "diwali", "url": URL, "expires_at": iso(T0 + 10 + DAY)})) is None
E = T0 + 10 + DAY
old = (200, {"code": "diwali", "url": URL})
gone = (410, {"error": "gone"})
new = (200, {"code": "diwali", "url": URL + "2"})
first = [open_(m.copy(), T0 + 59_000, (404, {"error": "not_found"})), open_(m.copy(), T0 + 61_000, (404, {"error": "not_found"})),
         open_(m.copy(), E + 59_000, old), open_(m.copy(), E + 62_000, old)]
assert open_(m, E + 5_000, gone)
assert create(m, E + 10_000, {"url": URL + "2", "alias": "diwali"}, (201, {"code": "diwali", "url": URL + "2"})) is None
first + [open_(m.copy(), E + 20_000, new), open_(m.copy(), E + 20_000, old), open_(m.copy(), E + 20_000, gone),
         open_(m.copy(), E + 62_000, old), open_(m.copy(), E + 66_000, gone)]`)
  assert.deepStrictEqual(out, [true, false, true, false, true, true, true, false, false])
})

// Why: the suite was prepared before the file errors were reported, so a missing template was a TypeError in the meter's
// workload and never the message that names it
test('loadSuite reports a sample with no requests for an endpoint, not a TypeError', (t) => {
  const os = require('os')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lld-sample-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  fs.cpSync(path.join(REAL_ROOT, SLUG), path.join(tmp, SLUG), { recursive: true })
  const at = path.join(tmp, SLUG, 'lld/lld.yaml')
  const lld = require('yaml').parse(fs.readFileSync(at, 'utf8'))
  delete lld.sample_workload.endpoints['POST /links']
  fs.writeFileSync(at, require('yaml').stringify(lld))
  assert.throws(() => require('../judge2/lld/runner/suite').loadSuite(SLUG, { root: tmp }), /cannot be judged with:[\s\S]*no requests for POST \/links/)
})
