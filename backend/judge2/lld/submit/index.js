'use strict'
// Why this file exists: one place that says what Submit for LLD offers the app. server.js builds it once
// (createLldSubmit), starts its queue and hands it to createApp; app.js mounts its routes. Server only.
//
// Known limits (accepted, the same as the old judge unless said):
// - The judge and the reader's code share one worker. Code that broke out of the Python sandbox into JavaScript could
//   make up its own verdict, read the hidden tests (in memory and on disk), use fs and child_process as far as the
//   runner's systemd unit lets it, leave a process behind, or replace its instance's socket and so touch later runs.
// - A hidden test's pass or fail tells a reader a few bits about it; only the rate limits bound that.
// - Reader code that can tell the meter's sample requests or the tests' values apart could behave well only for them.
// - The verdict is as good as the engine's model: a setting inside a reader's file is taken at its word.
const { createLldProblems } = require('./problems')
const { createLldQueue } = require('./queue')
const { createLldSubmitController } = require('./controller')
const { createLldSubmitRoutes } = require('./routes')
const limits = require('./limits')

// instances: the runner sockets; root: the problems folder (hidden tests included, server only); now: the app's clock
function createLldSubmit({ instances, root, now, records, limit, ...queueOptions }) {
  const problems = createLldProblems({ root })
  const queue = createLldQueue({ instances, problems, now, ...queueOptions })
  const controller = createLldSubmitController({ problems, queue, now, records, limit })
  return { controller, queue }
}

module.exports = { createLldSubmit, createLldSubmitRoutes, limits }
