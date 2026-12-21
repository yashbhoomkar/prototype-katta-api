'use strict'
// Why this file exists: on Submit a reader sees bands, never exact numbers (21 section 11: "Numbers: Bands"; 22 section 1), so a
// design cannot be tuned to a hidden number. The judge's own result carries exact figures for the visible tests (details) and for
// the peak (busy, p99). This turns it into the Submit view in one place, by WHITELISTING fields: a field added to the judge's result later
// stays out of the response until someone puts it here on purpose.
//
// Hidden tests need no extra work: the judge already gives them a summary with no numbers and no details (verdict/result.js).
// What this file removes is the visible tests' details, which hold exact numbers (busy %, p99 ms) that Run shows but Submit must not.

// Why shape details survive: a shape finding names parts and arrows (structure, no load numbers) and is the reader's to-do list for a
// Design Error; every other stage's details are numbers
const keepDetails = (t) => t.shown === 'visible' && t.stage === 'shape' && t.details !== null

function bandTest(t) {
  return {
    id: t.id,
    title: t.title,
    layer: t.layer,
    shown: t.shown,
    stage: t.stage,
    status: t.status,
    verdict: t.verdict,
    summary: t.summary,
    details: keepDetails(t) ? t.details : null,
  }
}

// Why { rule, title, where?, message? } copied by name: a Design Error's rows are structural sentences; copying known fields keeps an
// unexpected field of a future rule out
function bandDesignError(e) {
  return { rule: e.rule, title: e.title, code: e.code ?? null, part: e.part ?? null, where: e.where ?? null, message: e.message }
}

// Why parts reduced to the band: "link_server over 100 %" is the sentence of the result screen; the percentage itself is withheld
function bandPart(p) {
  return { id: p.id, kind: p.kind, units: p.units, band: p.band, over: p.over }
}

// Why the target stays and the measured time goes: the p99 target is in the problem the reader sees; the figure measured on the hidden
// load is not
function bandEndpoint(e) {
  return { key: e.key, targetMs: e.targetMs, withinTarget: e.withinTarget, served: e.served }
}

// Why baseCost is not copied: the price estimate is information for the meter and Run only (22 section 10, H9b); the Submit
// result and its stored record keep to the verdict and the banded figures, so leaving it out is deliberate
function bandResult(result) {
  return {
    format: result.format,
    judge: result.judge,
    problem: result.problem,
    mode: result.mode,
    complete: result.complete,
    testsVersion: result.testsVersion,
    problemVersion: result.problemVersion,
    verdict: result.verdict,
    verdictTitle: result.verdictTitle,
    stage: result.stage,
    tests: result.tests.map(bandTest),
    designErrors: result.designErrors.map(bandDesignError),
    warnings: result.warnings.map((w) => ({ code: w.code, part: w.part ?? null, message: w.message })),
    parts: result.parts.map(bandPart),
    endpoints: result.endpoints.map(bandEndpoint),
  }
}

module.exports = { bandResult }
