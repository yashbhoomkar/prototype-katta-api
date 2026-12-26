// The TestResult of 23-LLD-JUDGE-PLAN.md section 3: id, layer, visible or hidden, pass, fail or skip, a summary safe to
// show for hidden tests, details for visible ones.
// Why one builder for every kind: the hidden-test rule (21 section 7.4, "A hidden test: its title only") must hold
// for every kind the same way, so it is written once, here; a kind never builds a result by hand.
const { failureVerdict } = require('../verdict/verdict')
const { maySkip } = require('./skips')
const { noteOf } = require('../transformers/old_reads')

// The hops of a trace as "part#copy". Why: 21 section 7.4 shows a failing visible request's path through the design,
// and the copy number tells the reader which server copy answered (requests alternate, L-G03).
const pathOf = (trace) => (trace && Array.isArray(trace.hops) ? trace.hops.map((h) => `${h.part}#${h.copy}`) : [])

// Why every field named: the hidden-test result is built from this list only, so nothing else can leak by accident.
function base(test) {
  return {
    id: test.id,
    title: test.title,
    layer: test.layer,
    ...(test.generic ? { generic: test.generic } : {}),
    // Why never for a hidden test: a case names what was sent (21 section 7.4, "its title only")
    ...(test.case && test.visibility !== 'hidden' ? { case: test.case } : {}),
    visibility: test.visibility,
    kind: test.kind,
    stage: test.stage,
    endpoints: test.endpoints,
  }
}

// outcome: { failure: null | { step, send?, reason, request?, expected?, actual?, trace?, check?, schedule? },
// traces: [traces of the run shown], skip?: reason }.
function testResult(test, outcome) {
  const out = base(test)
  // Why checked here: every result is built here, so no skip outside the list can reach a verdict (tests/skips.js)
  if (outcome.skip && !maySkip(outcome.skip)) return testResult(test, { failure: { where: '', reason: outcome.skip }, traces: [] })
  if (outcome.skip) return { ...out, status: 'skip', summary: test.visibility === 'hidden' ? test.title : `${test.title}: ${outcome.skip}` }
  if (!outcome.failure) {
    // Why checked against the row too: only a row that may only note can carry one (tests/run.js)
    const note = test.noteOnly && outcome.note ? { note: noteOf(outcome.note, outcome.parts) } : {}
    return { ...out, status: 'pass', summary: test.title, ...note, ...(test.visibility === 'visible' ? { traces: outcome.traces } : {}) }
  }
  const f = outcome.failure
  // Why a refused valid request is a wrong answer: the test that met it (an index, the peak) says nothing about it
  const verdict = f.refused ? 'Wrong Answer' : failureVerdict(test.stage, f.trace ? f.trace.error : f.error || null)
  // Why named: a limit fails inside whichever test met it, and the reader should see which rule it was (L-G13)
  const limit = verdict.endsWith('Limit Exceeded') ? { limit: 'L-G13' } : {}
  // Why no inputs or answers for a hidden test, only the rule it checks (`why`): the reader's code could otherwise print hidden inputs back (21 7.4)
  if (test.visibility === 'hidden') return { ...out, status: 'fail', verdict, ...limit, summary: test.title, ...(test.why ? { why: test.why } : {}) }
  // Why no step when f.step is null: the design could not run at all, so no step is to blame (review of PR #171)
  // Why `where` may be given: a failure of the design (L-G14) belongs to no step, and '' then leaves the place out
  const where = f.where ?? (f.check ? `check ${f.check}` : f.step == null ? 'before the first step' : `step ${f.step + 1}${f.send !== undefined ? `, request ${f.send + 1} sent at once` : ''}`)
  return {
    ...out,
    status: 'fail',
    verdict,
    ...limit,
    // Why without the title: "Queries on big tables use an index" would send the reader to the wrong place
    summary: f.refused ? `${f.reason[0].toUpperCase()}${f.reason.slice(1)}` : `${test.title}: ${where}${f.schedule ? ` (what happened: ${f.schedule})` : ''}${where ? ': ' : ''}${f.reason}`,
    details: {
      step: f.step ?? null,
      ...(f.send !== undefined ? { send: f.send } : {}),
      ...(f.check ? { check: f.check } : {}),
      ...(f.schedule ? { schedule: f.schedule } : {}),
      reason: f.reason,
      // Why the failure's own source first: a generic row runs many visible tests and names the one that failed
      ...(f.source || test.source ? { source: f.source || test.source } : {}),
      request: f.request || null,
      expected: f.expected || null,
      actual: f.actual ? { status: f.actual.status, body: f.actual.body } : null,
      path: pathOf(f.trace),
      // Why the record and not the whole trace: it names the reader's own file and line (21 section 7.4)
      error: (f.trace ? f.trace.error : f.error) || f.crash || null,
    },
    traces: outcome.traces,
  }
}

module.exports = { testResult, pathOf }
