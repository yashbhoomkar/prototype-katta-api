'use strict'
// Why this file exists: the frontend copies backend/judge/core (JUDGE.md 6) and needs one door into it.
module.exports = {
  ...require('./constants'),
  constants: require('./constants'),
  Engine: require('./engine').Engine,
  ScenarioRunner: require('./scenario').ScenarioRunner,
  judgeSubmission: require('./submission').judgeSubmission,
  pyinit: require('./pyinit')
}
