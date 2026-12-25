'use strict'
// Why this file exists: one place that says what contests offer the app (the same shape as judge2/hld/submit/index.js). server.js builds it once
// (createContests) and hands it to createApp; app.js mounts the routes.
const { createDraws } = require('./draw')
const { createRanking } = require('./ranking')
const { createContestController } = require('./controller')
const { createContestRoutes } = require('./routes')

// contests: loadContests() result { list, byId }; pool: contestPool() result; now: the app's clock, injected; randomInt: for tests of the draw
// onDeleted: how the ranking hears of deleted accounts (default: the repo's); isOpen and heal are for step 3 (see ranking.js)
function createContests({ contests, pool, now, randomInt, onDeleted, isOpen, heal }) {
  const draws = createDraws({ pool, now, randomInt })
  const ranking = createRanking({ now, onDeleted, isOpen, heal })
  const controller = createContestController({ contests, pool, draws, ranking, now })
  return { controller, ranking, draws }
}

module.exports = { createContests, createContestRoutes }
