'use strict'
// Why this file exists: the frontend copies backend/judge/core (JUDGE.md 6) and needs one door into it.
module.exports = {
  ...require('./constants'),
  constants: require('./constants'),
  Engine: require('./engine').Engine,
  ScenarioRunner: require('./scenario').ScenarioRunner,
  judgeSubmission: require('./submission').judgeSubmission,
  // the whole judge for a design: compile, wiring and correctness, as one verdict (step 2)
  judgeDesign: require('./judge').judgeDesign,
  parts: require('./parts'),
  types: require('./types'),
  pyinit: require('./pyinit')
}
