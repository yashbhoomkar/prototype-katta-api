'use strict'
// Why this file exists: what a Submit may show (21 sections 7.4 and 11), in one place, by naming every field that is kept:
// a field added to the judge's result later stays out until someone adds it here on purpose.
//   - a hidden test: its title and whether it passed; a failed one also says which rule it checks and which endpoints it is about
//   - a visible test: what Run shows, cut to a bounded size, with the re-test's figures as bands
// Used in the runner's worker (so hidden details never leave it) and again by the API (which does not trust its input).
const { cap, capText } = require('./cap')
const { bandText } = require('./band')

// Why a closed list: the verdict is stored and decides Solved, so an unknown word is a judge failure, never shown
const VERDICTS = Object.freeze(['Accepted', 'Compile Error', 'Wiring Error', 'Wrong Response', 'Wrong Answer', 'Runtime Error',
  'Time Limit Exceeded', 'Memory Limit Exceeded', "Doesn't Scale", 'Not Fault Tolerant', 'Judge Error'])
// Why these: only the re-test's sentences hold measured figures
const MEASURED_STAGES = new Set(['design', 'fault'])
// Why 512 KB: far above an ordinary result (about 60 KB); past it the traces, then the details, are dropped
const MAX_RESULT_BYTES = 512 * 1024

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const list = (v, max) => (Array.isArray(v) ? v.slice(0, max) : [])
const text = (v, max) => (typeof v === 'string' ? capText(v, max) : null)
// Why only the keys present: the screen reads an absent field and a null one differently
const pick = (from, keys) => Object.fromEntries(keys.filter((k) => from[k] !== undefined).map((k) => [k, cap(from[k])]))

// Why `detail` is left out of a hop: it is the meter's facts (query plans, cache sizes), which the screen does not draw
const hop = (h) => pick(isObject(h) ? h : {}, ['part', 'copy', 'operation', 'outcome', 'start_ms', 'end_ms'])
const trace = (t) => ({
  ...pick(t, ['request_id', 'start_ms', 'end_ms', 'response', 'error', 'statements', 'lines_truncated']),
  hops: list(t.hops, 50).map(hop),
  lines: cap(list(t.lines, 200)),
  logs: list(t.logs, 20).map((l) => cap(l)),
})

// Why here: the YAML names the author's file, which a reader never sees; one place turns it into words they know
const ruleWords = (why) => text(why, 500)?.replace(/^problem\.yaml /, 'The problem ') ?? null

// Why `why` and `endpoints` only on a failure: they tell the reader which rule broke, and both are public in the description; no input or answer is kept
function hiddenTest(t) {
  const title = text(t.title, 300)
  const rule = t.status === 'fail' ? ruleWords(t.why) : null
  return {
    ...pick(t, ['id', 'layer', 'visibility', 'status', 'verdict']),
    title,
    summary: title,
    ...(rule ? { why: rule, ...pick(t, ['endpoints']) } : {}),
  }
}

function visibleTest(t) {
  const say = MEASURED_STAGES.has(t.stage) ? bandText : (s) => s
  const out = {
    ...pick(t, ['id', 'title', 'layer', 'generic', 'case', 'visibility', 'kind', 'stage', 'endpoints', 'status', 'verdict', 'limit']),
    summary: say(text(t.summary, 1000)),
    // Why kept: what a passing test saw and the reader should know (L-G17)
    ...(typeof t.note === 'string' ? { note: text(t.note, 1000) } : {}),
  }
  if (isObject(t.details)) {
    out.details = pick(t.details, ['step', 'send', 'check', 'schedule', 'source', 'request', 'expected', 'actual', 'path', 'error'])
    out.details.reason = say(text(t.details.reason, 1000))
  }
  if (Array.isArray(t.traces)) out.traces = list(t.traces, 20).filter(isObject).map(trace)
  return out
}

// Why 'visible' must be said: a test whose visibility is missing or unknown is treated as hidden
const redactTest = (t) => (t.visibility === 'visible' ? visibleTest(t) : hiddenTest(t))

// A build or wiring finding: about the reader's own files only (no test has run when there is one)
const finding = (e) => ({
  ...pick(e, ['kind', 'verdict', 'file', 'line', 'column', 'rule', 'message']),
  ...(isObject(e.arrow) ? { arrow: pick(e.arrow, ['from', 'to']) } : {}),
})

const tooBig = (out) => Buffer.byteLength(JSON.stringify(out)) > MAX_RESULT_BYTES

// The LldResult the reader sees, or null when `result` is not one (the caller then says Judge Error).
function redactResult(result) {
  if (!isObject(result) || !VERDICTS.includes(result.verdict) || !Array.isArray(result.results)) return null
  const out = {
    verdict: result.verdict,
    stage: text(result.stage, 40),
    testsVersion: Number.isInteger(result.testsVersion) ? result.testsVersion : null,
    results: list(result.results, 300).filter(isObject).map(redactTest),
    endpoints: cap(isObject(result.endpoints) ? result.endpoints : {}),
    parts: cap(isObject(result.parts) ? result.parts : {}),
    errors: list(result.errors, 50).filter(isObject).map(finding),
  }
  // Why in this order: traces are the bulk and the least needed; the verdict and every test's line always stay
  for (const drop of ['traces', 'details']) {
    if (!tooBig(out)) break
    for (const t of out.results) delete t[drop]
  }
  return out
}

module.exports = { redactResult, VERDICTS, MAX_RESULT_BYTES }
