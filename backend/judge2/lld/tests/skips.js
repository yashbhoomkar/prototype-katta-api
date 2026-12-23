// Why this file exists: a design is accepted only when every test that applies to it ran and passed. These are the only
// reasons a test may be left out: each lies in the problem or in the kind of design, never in what the reader's code did.
// Why a list and not a flag at each skip: a new skip is refused (a failure) until someone adds it here and says why.
'use strict'

const MAY_SKIP = Object.freeze([
  // the design has no part of the kind the test is about (tests/run.js `needs`, and the re-test's fault and queue plans)
  /^your design has no /,
  /^the design has no (part that can lose a unit|database|cache|queue with a reader)$/,
  // the problem's own lld.yaml skips it, with its reason
  /^skipped for this problem: /,
  // the description or the visible tests give nothing to make the test from
  /^the description has no (success example for this endpoint|writing endpoint)$/,
  /^no request in the description or the visible tests gives this error$/,
  /^no visible test has a request this test applies to$/,
  /^the visible tests have no two writing requests$/,
  /^the wait for the second delivery would move a later request past its time$/,
  /^lld\.yaml has no sample workload$/,
  // the browser has no behaviour model; Submit does (21 section 11)
  /^checked on Submit$/,
  // Run only, where the verdict is then Incomplete and never Accepted (browser.js)
  / is not written yet$/,
])

const maySkip = (reason) => MAY_SKIP.some((p) => p.test(reason))

module.exports = { maySkip }
