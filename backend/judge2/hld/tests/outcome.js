'use strict'
// Why this file exists: every test kind ends the same way: run some checks, then say pass or fail with a sentence that is safe
// to show and, for a test the reader may see, the details behind it. These helpers build that one shape (an "outcome") so a
// kind file is only about its own scenario (22 section 9, L: every kind returns the same thing).
//
// An outcome is { status: 'pass' | 'fail' | 'skip', safe?, text?, data? }:
//   safe - one sentence with no numbers from the problem; the only words a hidden test ever shows
//   text - the same with numbers, for a visible test
//   data - structured details for a visible test (the result screen draws from it)
const { CHECKS } = require('../checks')
const { hasLaterWork } = require('../load/problemSpec')

// Why three constructors: every kind returns the same {status, safe, text, data} shape, so the verdict and the hidden-test stripping never branch on the kind
// pass: carries data only (the numbers a visible test may show)
const pass = (data) => ({ status: 'pass', data })
// Why one sentence: every test about the loss of a zone says the same when the drawing names none
const NO_ZONES = 'Not checked: the drawing has no zones.'
const skip = (why) => ({ status: 'skip', safe: why, text: why })
const fail = (safe, text, data) => ({ status: 'fail', safe, text: text ?? safe, data })

// Why one function: most kinds run several checks on one report and fail if any does; the reasons are joined so the reader
// sees every problem, not only the first
// Why one sentence for every test kind: a full server looks like a server problem, and the fix is in what it waits for.
// No numbers, so a hidden test may show it
function fillText(server, waitingFor) {
  const what = waitingFor ?? 'the parts they call'
  return `Requests waiting for ${what} fill the servers (${server}), so requests that never use ${what} fail too. Wait for less in each request, move that work behind a queue, or add more copies.`
}
// Why grouped by what is waited for: server groups side by side fill for the same reason, which is said once. Why two shapes:
// a steady report has one figure, a timeline report says whether full places ever turned requests away
function filled(report) {
  const servers = new Map()
  for (const p of report.parts ?? []) {
    if (!p.held || !(p.held.full ?? p.held.busy > 1)) continue
    servers.set(p.held.waitingFor, [...(servers.get(p.held.waitingFor) ?? []), p.id])
  }
  return [...servers].map(([waitingFor, ids]) => fillText(ids.join(', '), waitingFor))
}

function runChecks(report, list) {
  const failed = []
  for (const { id, params } of list) {
    const r = CHECKS[id].check(report, params)
    if (!r.pass) failed.push({ check: id, ...r })
  }
  if (failed.length === 0) return null
  const full = filled(report)
  return {
    // Why apart from the reasons: the safe reasons have no full stop of their own
    safe: full.length === 0 ? failed.map((f) => f.safe).join('; ') : `${failed.map((f) => f.safe).join('; ')}. ${full.join(' ')}`,
    text: [failed.map((f) => f.reason).join(' '), ...full].join(' '),
    failed,
  }
}

// Why the same trimmed view everywhere: the result screen and the details of every steady-load test show the same table, and a
// test must not hand out the engine's whole frozen report (it holds more than a reader needs)
function steadyView(report) {
  return {
    multiplier: report.scenario.multiplier,
    busiest: report.busiest,
    parts: report.parts.map((p) => ({ id: p.id, kind: p.kind, units: p.units, busy: p.busy, limit: p.limit, over: p.over })),
    endpoints: report.endpoints.map((e) => ({ key: e.key, rate: e.rate, p99Ms: e.p99Ms, targetMs: e.targetMs, errorRate: e.errorRate, withinTarget: e.withinTarget })),
  }
}

// Why a helper: three kinds start a timeline run and read the same two limits from the problem unless the test sets its own
function limitsOf(spec, params) {
  return { maxErrorRate: params.max_error_rate ?? spec.targets.maxErrorRate, recoverWithinS: params.recover_within_s ?? spec.targets.recoverWithinS }
}

// Why: later work never shows as errors, so after a failure the chaos tests must also ask that the backlog empties, within the
// problem's drain limit (its recovery limit when it has none) from `fromS`; the run is made long enough to see it. A problem
// with no later work gets no extra check and the usual run.
function drainAfter(spec, fromS) {
  if (!hasLaterWork(spec)) return { checks: [], options: undefined }
  const within = spec.targets.queueDrainWithinS ?? spec.targets.recoverWithinS
  return { checks: [{ id: 'drains_within', params: { within_s: within, from_s: fromS } }], options: { durationS: Math.max(60, Math.ceil(fromS + within + 10)) } }
}

module.exports = { fillText, NO_ZONES, pass, skip, fail, runChecks, steadyView, limitsOf, drainAfter }
