'use strict'
// Why this file exists: one place that says what contests offer the app (the same shape as judge2/hld/submit/index.js). server.js builds it once
// (createContests) and hands it to createApp; app.js mounts the routes.
const { createDraws } = require('./draw')
const { createRanking } = require('./ranking')
const { createContestController } = require('./controller')
const { createContestRoutes } = require('./routes')
const { createContestSubmit } = require('./submit')

// contests: loadContests() result { list, byId }; pool: contestPool() result; now: the app's clock, injected; randomInt: for tests of the draw
// onDeleted: how the ranking hears of deleted accounts (default: the repo's)
// judges: the two judges' Submit (submit.js); without them there are no Submit routes
function createContests({ contests, pool, now, randomInt, onDeleted, judges }) {
  const draws = createDraws({ pool, now, randomInt })
  const submit = judges ? createContestSubmit({ contests, draws, judges, now }) : null
  // the ranking asks the Submit part what is still open and settles pending rows through it
  const ranking = createRanking({ now, onDeleted, isOpen: submit?.isOpen, heal: submit?.heal })
  const controller = createContestController({ contests, pool, draws, ranking, now })
  // onLldEnd: server.js registers it on the LLD queue
  return { controller, ranking, draws, submit, onLldEnd: submit?.onLldEnd }
}

module.exports = { createContests, createContestRoutes }
