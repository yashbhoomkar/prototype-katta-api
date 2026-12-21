'use strict'
// Why this file exists: HldResult (22 section 3) is the judge's own result format, shown by its own screen: the verdict, the stage
// that decided it, the tests version it was judged on, every TestResult, and the parts and endpoints at the peak. Building it is
// one function so that Run, Submit and the calibrate command all read the same shape. It holds data only (no functions), so it
// can be saved, sent to the browser and compared.
//
// A TestResult is { id, title, layer: 'generic' | 'specific', shown: 'visible' | 'hidden', stage, status: 'pass' | 'fail' | 'skip',
// verdict (when failed), summary, details }. `summary` is safe for any reader. `details` is the numbers and sentences behind it and
// is ONLY set for a visible test: a hidden test never carries one (21 section 6; the safety of this is tested).
const { VERDICTS, STAGE_VERDICT, verdictFor } = require('./index')
const { busyBand } = require('./bands')

// Why a sentence builder here: the summary has one shape for every test ("Title: failed. Busiest part ..."), so a screen can show
// it without knowing the kind
function summaryOf(title, status, safe) {
  const tail = safe ? ` ${String(safe).replace(/\.?$/, '.')}` : ''
  if (status === 'pass') return `${title}: passed.`
  if (status === 'skip') return `${title}: skipped.${tail}`
  return `${title}: failed.${tail}`
}

// Why the outcome is stripped here and nowhere else: this is the single point where a hidden test's numbers could leak, so it is
// the single point that removes them. `outcome` is { status, safe?, text?, data? } from a kind or a shape rule.
function testResult(entry, outcome) {
  const visible = entry.shown === 'visible'
  const details = visible ? { text: outcome.text ?? null, ...(outcome.data === undefined ? {} : { data: outcome.data }) } : null
  return {
    id: entry.id,
    title: entry.title,
    layer: entry.layer,
    shown: entry.shown,
    stage: entry.stage,
    status: outcome.status,
    verdict: outcome.status === 'fail' ? STAGE_VERDICT[entry.stage] : null,
    summary: summaryOf(entry.title, outcome.status, outcome.safe),
    details,
  }
}

// Why parts and endpoints from the peak: they are what the result screen draws ("link_server 67 % busy"); they come from H-G06's own
// run, which is a visible test, so they are not a leak. The band is next to the number so Submit can show the band alone.
function peakView(steady) {
  return {
    parts: steady.parts.map((p) => ({ id: p.id, kind: p.kind, units: p.units, busy: p.busy, band: busyBand(p.busy), limit: p.limit, over: p.over })),
    endpoints: steady.endpoints.map((e) => ({ key: e.key, p99Ms: e.p99Ms, targetMs: e.targetMs, errorRate: e.errorRate, withinTarget: e.withinTarget, served: e.served })),
  }
}

// Why one builder: every path out of the judge (a drawing that does not even load, a drawing with shape errors, a full run) ends in
// the same shape, so a screen never has to ask "which kind of result is this?"
function buildResult({ slug, mode, testsVersion, problemVersion, tests, designErrors = [], warnings = [], peak = null, baseCost = null }) {
  const { verdict, stage } = verdictFor(tests)
  return {
    format: 1,
    judge: 'hld',
    problem: slug,
    mode,
    // Why: Run judges the visible tests only, so a Run pass is not a Submit pass and a screen must not call it "done"
    complete: mode === 'submit',
    testsVersion,
    problemVersion,
    verdict,
    verdictTitle: VERDICTS[verdict],
    stage,
    tests,
    designErrors,
    warnings,
    parts: peak === null ? [] : peak.parts,
    endpoints: peak === null ? [] : peak.endpoints,
    // Why a field of its own and null for a drawing that could not be read: the monthly price estimate (price/) is information only and no
    // stage or verdict reads it; the same function gives the web meter its number
    baseCost,
  }
}

module.exports = { buildResult, testResult, peakView, summaryOf }
