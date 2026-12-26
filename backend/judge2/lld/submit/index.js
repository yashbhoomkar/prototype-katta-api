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
const path = require('node:path')
const { loadComponents } = require('../../../services/componentStore')
const { createLldProblems } = require('./problems')
const { createLldQueue } = require('./queue')
const { createLldSubmitController } = require('./controller')
const { createLldSubmitRoutes } = require('./routes')
const { createCompiler } = require('./compiler')
const { createCompileRoutes } = require('./compileRoute')
const limits = require('./limits')

// Why a default: tests build this without a server; server.js passes the components it already loaded, so there the file is read once
const defaultBlockOf = () => {
  const { lookup } = loadComponents(path.join(__dirname, '../../../../content/components.json'))
  return (kind) => lookup.get(kind)?.block
}

// Which languages a design may be written in, from LLD_LANGUAGES ("python,cpp"). Why Python always and unknown words dropped: a typing
// mistake in a setting must not take the judge away
const LANGUAGES = ['python', 'cpp']
const languagesOf = (text = '') => LANGUAGES.filter((l) => l === 'python' || text.split(',').map((w) => w.trim()).includes(l))

// languages: languagesOf(..); compilerSocket: the compile service's, absent when it is not installed (then there is no C++);
// instances: the runner sockets; root: the problems folder (hidden tests included, server only); now: the app's clock; blockOf: component id -> block
function createLldSubmit({ instances, root, now, records, limit, languages: wanted = ['python'], compilerSocket, compilerRunner, blockOf = defaultBlockOf(), ...queueOptions }) {
  const problems = createLldProblems({ root })
  const compiler = compilerSocket ? createCompiler({ socket: compilerSocket, runner: compilerRunner }) : null
  const languages = compiler ? wanted : wanted.filter((l) => l !== 'cpp')
  const queue = createLldQueue({ instances, problems, compiler, now, ...queueOptions })
  const controller = createLldSubmitController({ problems, queue, now, blockOf, languages, records, limit })
  // app.js knows who is signed in, so it gives optionalAuth
  const compileRoutes = ({ optionalAuth }) => createCompileRoutes({ languages, compiler, problems, optionalAuth, now, limit: limit?.compile })
  // problems too: the contest checks the problem has an LLD judge before it reads a body
  return { controller, queue, problems, compileRoutes }
}

module.exports = { createLldSubmit, createLldSubmitRoutes, languagesOf, limits }
