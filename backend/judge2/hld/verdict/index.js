'use strict'
// Why this file exists: the verdict table of 21 section 6.1 and 22 section 4: "the first failing stage gives the verdict". A table
// is clearer than a branch per verdict (22 section 9: no object per verdict), and it is the one place that says which stage means
// which verdict and in which order the stages come.

// Why this order: it is the order of 21 section 6.1 (shape, load, rush, headroom, one part down, one zone down, chaos); the
// first stage with a failing test decides the verdict, so a drawing with an error in shape never gets told about its chaos
const STAGES = Object.freeze([
  { id: 'shape', verdict: 'design_error' },
  { id: 'load', verdict: 'doesnt_scale' },
  { id: 'rush', verdict: 'doesnt_scale' },
  { id: 'headroom', verdict: 'doesnt_scale' },
  { id: 'one_down', verdict: 'not_fault_tolerant' },
  { id: 'zone_down', verdict: 'not_fault_tolerant' },
  { id: 'chaos', verdict: 'not_fault_tolerant' },
])

// Why titles here and not in each result: the words a reader sees are one table, so a wording change is one line
const VERDICTS = Object.freeze({
  design_error: 'Design Error',
  doesnt_scale: "Doesn't Scale",
  not_fault_tolerant: 'Not Fault Tolerant',
  design_accepted: 'Design Accepted',
})

// Why: a problem-specific row names a verdict (`on_fail`), not a stage; this says which stage such a row sits in. The stage is the
// last one of its verdict, so a generic test of the same verdict that fails earlier is still reported first.
const STAGE_OF_VERDICT = Object.freeze({ design_error: 'shape', doesnt_scale: 'headroom', not_fault_tolerant: 'chaos' })

const STAGE_INDEX = Object.freeze(Object.fromEntries(STAGES.map((s, i) => [s.id, i])))
const STAGE_VERDICT = Object.freeze(Object.fromEntries(STAGES.map((s) => [s.id, s.verdict])))

// Why: `results` are TestResults (each has `stage` and `status`). Skipped tests never fail a design. Returns the verdict and the
// stage that decided it (null stage for Design Accepted).
function verdictFor(results) {
  let first = null
  for (const r of results) {
    if (r.status !== 'fail') continue
    if (first === null || STAGE_INDEX[r.stage] < STAGE_INDEX[first]) first = r.stage
  }
  return first === null ? { verdict: 'design_accepted', stage: null } : { verdict: STAGE_VERDICT[first], stage: first }
}

module.exports = { STAGES, VERDICTS, STAGE_OF_VERDICT, STAGE_INDEX, STAGE_VERDICT, verdictFor }
