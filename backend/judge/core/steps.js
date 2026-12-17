'use strict'
// Why this file exists: both the judge file validator (models/Judge.js) and the scenario runner (scenario.js) have to decide
// what kind of step a test step is, and a rule written twice drifted: `{ expect, expect_query, args }` was one step to the
// validator (an expect_query carries its own `expect`) and a plain `expect` to the runner, which never ran the query.
// One rule here, used by both.

// the keys that name a step's kind (JUDGE.md 5.3.1)
const STEP_KINDS = ['call', 'expect', 'deliver', 'advance', 'fault', 'expect_external', 'expect_query']

// { kind, kinds }: kinds is every kind key the step has, kind the one it is run as. expect_query wins whenever it is present,
// because its own `expect` is part of it; otherwise it is the first key (so a step with two kinds is still reported, by the validator)
const stepKind = (step) => {
  const kinds = STEP_KINDS.filter((k) => Object.hasOwn(step, k))
  const kind = kinds.includes('expect_query') ? 'expect_query' : kinds[0]
  return { kind, kinds }
}

// how many kind keys make a well-formed step: an expect_query has its `expect` as well, any other step has exactly one
const kindKeysOf = (kind) => (kind === 'expect_query' ? 2 : 1)

module.exports = { STEP_KINDS, stepKind, kindKeysOf }
