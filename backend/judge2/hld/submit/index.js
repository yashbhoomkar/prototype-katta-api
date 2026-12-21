'use strict'
// Why this file exists: one place that says what Submit for HLD offers the app, as `judge2/hld/index.js` does for the judge. server.js builds it once
// (createHldSubmit) and hands it to createApp; app.js mounts its routes. Server only: nothing here is ever bundled for the browser.
const { judgeHld } = require('../judge')
const { createHldQueue } = require('./queue')
const { createHldSubmitController } = require('./controller')
const { createHldSubmitRoutes } = require('./routes')
const limits = require('./limits')

// store: the ProblemStore with the hidden tests (load/nodeStore.js); now: the clock (the app's, injected); limit: { perMinute, perDay } for tests
function createHldSubmit({ store, now, judge = judgeHld, limit, maxWaiting = limits.MAX_WAITING }) {
  const queue = createHldQueue({ maxWaiting })
  const controller = createHldSubmitController({ store, judge, queue, now, limit })
  return { controller, queue }
}

module.exports = { createHldSubmit, createHldSubmitRoutes, limits }
