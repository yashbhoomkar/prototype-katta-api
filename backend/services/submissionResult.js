// service: turns what a judge run returned into what is stored and shown (JUDGE.md 7.2, 9.2), from an allowlist so a hidden-test leak cannot last in the row.
// Pure functions, no database. Used by services/judgeQueue.js when it writes a result.
const { VERDICTS } = require('../models/Submission')
const C = require('../judge/core/constants')
const { isObject } = require('../models/rules')

// the one message of a result the judge could not produce (JUDGE.md 7.1: Judge Error asks the reader to submit again); the same words as core's own
const JUDGE_ERROR_MESSAGE = 'the judge failed; please submit again'

// a stored result may not grow without bound whatever the reader's code printed or returned: the logs are capped per test by core, this is the whole
const MAX_RESULT_BYTES = 512 * 1024

// a count that is not a non-negative integer is stored as 0, so a forged figure never reaches the row
const count = (v) => (Number.isInteger(v) && v >= 0 ? v : 0)
// only strings pass; anything else is null, so an object cannot smuggle fields through a text slot
const text = (v) => (typeof v === 'string' ? v : null)

// the group a test belongs to (JUDGE.md 8.9); anything else is the problem's own
const group = (t) => (t.group === 'generic' ? 'generic' : 'problem')

// a hidden test shows its title and nothing else (JUDGE.md 7.2): no status detail, line count, log, message, step, input, value or traceback
const hiddenTest = (t) => ({ id: text(t.id), title: text(t.title), group: group(t), hidden: true, status: text(t.status), ...(t.verdict && { verdict: text(t.verdict) }) })

// a visible test keeps its compact result; the log is capped to the per-run limit of JUDGE.md 4 even if core's cap were ever lifted
const visibleTest = (t) => {
  const out = { ...t }
  delete out.hidden
  if (typeof out.log === 'string' && Buffer.byteLength(out.log) > C.LOG_LIMIT_BYTES) out.log = Buffer.from(out.log).subarray(0, C.LOG_LIMIT_BYTES).toString('utf8')
  return out
}

// a scale test: a hidden one shows its title, its status and, when it failed, the message (which is in bands) and nothing else (JUDGE.md 8.6); a visible one
// shows its bands. Exact figures (`busy`, `latencyMs`) exist only on Run, and are dropped here in case one ever reached a Submit.
const scaleTest = (t) => {
  if (t.hidden === true) return { id: text(t.id), title: text(t.title), kind: text(t.kind), group: group(t), hidden: true, status: text(t.status), ...(t.status === 'failed' && { message: text(t.message) }) }
  const out = { ...t }
  if (Array.isArray(out.parts)) out.parts = out.parts.map((p) => { const { busy, ...rest } = p; return rest })
  if (Array.isArray(out.functions)) out.functions = out.functions.map((f) => { const { latencyMs, ...rest } = f; return rest })
  return out
}

// the stress score in bands: the figures of the first stress test (JUDGE.md 5.5), plus the part that breaks first
const scoreOf = (score) => {
  if (!isObject(score)) return null
  const first = isObject(score.firstToBreak) ? score.firstToBreak : null
  return { maxRps: count(score.maxRps), headroom: typeof score.headroom === 'number' ? score.headroom : 0, atLeastMax: score.atLeastMax === true, bottleneck: first ? text(first.name) : null }
}

// The seconds of a visible chaos test (JUDGE.md 8.10), for the page's metrics panel. Why this is rebuilt field by field and refused unless it is in bands: a Submit's
// profiles include the hidden scenarios, so only the bands of JUDGE.md 7.2 may be stored (busy 0-2, backlog 0-1, latency 0-1, errors 0-1); exact series exist only on Run,
// and a result that carries them (or any series for a hidden test, which the caller filters out by id) is dropped rather than trusted.
const SERIES_SECONDS = C.CHAOS_SECONDS
// a band series keeps only 0, 1 or 2 (JUDGE.md 7.2), cut to the length of a test; any exact figure becomes 0
const bandsOf = (a) => (Array.isArray(a) ? a.slice(0, SERIES_SECONDS).map((v) => (v === 1 || v === 2 ? v : 0)) : [])
// see the comment above: field by field, bands only, or null
const seriesOf = (s) => {
  if (!isObject(s) || s.bands !== true) return null
  const parts = (Array.isArray(s.parts) ? s.parts : []).filter(isObject).slice(0, 200).map((p) => ({ part: text(p.part), name: text(p.name), busy: bandsOf(p.busy), ...(Array.isArray(p.queue) && { queue: bandsOf(p.queue) }) }))
  const functions = (Array.isArray(s.functions) ? s.functions : []).filter(isObject).slice(0, 12).map((f) => ({ name: text(f.name), targetMs: count(f.targetMs), latency: bandsOf(f.latency), errorRate: bandsOf(f.errorRate) }))
  const events = (Array.isArray(s.events) ? s.events : []).filter(isObject).slice(0, C.CHAOS_MAX_EVENTS).map((e) => ({ at: count(e.at), until: count(e.until), label: text(e.label) }))
  const traffic = (Array.isArray(s.traffic) ? s.traffic : []).slice(0, SERIES_SECONDS).map((m) => (typeof m === 'number' && Number.isFinite(m) ? m : 0))
  return { seconds: SERIES_SECONDS, bands: true, scenario: text(s.scenario), events, traffic, parts, functions }
}

// Builds { verdict, passed, total, hiddenPassed, score, ms, result } from a judge result: `result` is the text of everything else a reader may see.
// A result that is not a judge result at all (no known verdict) is refused with null, and the caller treats it as a failed run.
const toStored = (r) => {
  if (!isObject(r) || !VERDICTS.includes(r.verdict)) return null
  const hiddenFailure = isObject(r.failed) && r.failed.hidden === true
  const out = { stage: text(r.stage), message: hiddenFailure ? null : text(r.message) }
  out.results = (Array.isArray(r.results) ? r.results : []).filter(isObject).map((t) => (t.hidden === true ? hiddenTest(t) : visibleTest(t)))
  out.hints = (Array.isArray(r.hints) ? r.hints : []).slice(0, 100)
  if (hiddenFailure) out.failed = { id: text(r.failed.id), title: text(r.failed.title), group: group(r.failed), hidden: true }
  else if (isObject(r.failed)) out.failed = r.failed
  // static errors come from the reader's own files and canvas (never from a hidden test), so they are shown as they are, but only on the verdicts that have them
  if ((r.verdict === 'Compile Error' || r.verdict === 'Wiring Error' || r.verdict === 'Design Error') && Array.isArray(r.errors) && !hiddenFailure) out.errors = r.errors
  if (Array.isArray(r.parts)) out.parts = r.parts
  if (Array.isArray(r.described)) out.described = r.described
  // the HLD judge's mark and the parts still to code (JUDGE.md 5.7), so the page can say what is left
  if (r.hld === true) out.hld = true
  if (Array.isArray(r.toCode)) out.toCode = r.toCode.filter(isObject).slice(0, 200).map((p) => ({ part: text(p.part), name: text(p.name) }))
  const s = isObject(r.scale) ? r.scale : null
  const bandScore = s ? scoreOf(s.score) : null
  if (s) {
    const tests = (Array.isArray(s.tests) ? s.tests : []).filter(isObject).map(scaleTest)
    // a series is kept only for a test the reader may see in full: one that is in the list and not hidden (JUDGE.md 7.2)
    const series = {}
    if (isObject(s.series)) {
      for (const t of tests) {
        const one = t.hidden === true || !Object.hasOwn(s.series, t.id) ? null : seriesOf(s.series[t.id])
        if (one) series[t.id] = one
      }
    }
    out.scale = { estimate: false, bands: true, tests, score: bandScore, series }
  }

  let json = JSON.stringify(out)
  if (Buffer.byteLength(json) > MAX_RESULT_BYTES) {
    // the logs and the details of visible failures are the only things that can be big; the verdict, the titles and the bands are never cut
    out.results = out.results.map((t) => { const { log, failure, ...rest } = t; return rest })
    json = JSON.stringify(out)
  }
  return {
    verdict: r.verdict,
    passed: count(r.passed),
    total: count(r.total),
    hiddenPassed: r.hiddenPassed === true,
    score: bandScore,
    // for us only (JUDGE.md 9.2): kept on the row, never put in `result`
    ms: Number.isFinite(r.ms) ? Math.round(r.ms) : null,
    result: json,
  }
}

// The stored form of "the judge could not judge this" (JUDGE.md 6.1: the runner failed twice, or the problem lost its judge): total is the problem's visible tests so the page can still say "0 of N"
const judgeErrorStored = (total) => ({
  verdict: 'Judge Error',
  passed: 0,
  total: count(total),
  hiddenPassed: false,
  score: null,
  ms: null,
  result: JSON.stringify({ stage: 'run', message: JUDGE_ERROR_MESSAGE, results: [], hints: [] }),
})

module.exports = { toStored, judgeErrorStored }
