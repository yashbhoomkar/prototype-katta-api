'use strict'
// The one door into judge/core for the frontend, which copies this folder (JUDGE.md 6); it only re-exports.
// The backend requires the files directly.
module.exports = {
  ...require('./constants'),
  constants: require('./constants'),
  Engine: require('./engine').Engine,
  ScenarioRunner: require('./scenario').ScenarioRunner,
  judgeSubmission: require('./submission').judgeSubmission,
  // the whole judge for a design: compile, wiring and correctness, as one verdict (step 2)
  judgeDesign: require('./judge').judgeDesign,
  // the page's "Try an endpoint" panel: a session of requests replayed in a fresh world, never a verdict and never run by the server
  tryEndpoints: require('./try').tryEndpoints,
  // the scale stage (step 3): the shared simulator model, the profiles, the per-submission model, its tests and the review hints
  simModel: require('./simModel'),
  profiles: require('./profiles'),
  scale: require('./scale'),
  scaleTests: require('./scaleTests'),
  // the chaos tests over time (JUDGE.md 8.10): the timeline simulator and the verdict of a chaos test
  timeline: require('./timeline'),
  chaosTests: require('./chaosTests'),
  review: require('./review'),
  parts: require('./parts'),
  types: require('./types'),
  pyinit: require('./pyinit')
}
