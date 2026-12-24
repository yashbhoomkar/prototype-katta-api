'use strict'
// Why this file exists: the entry point systemd runs for each judge-runner instance (ops/judge-runner@.service). It
// reads nothing but its own instance name: no database, no session secret, no network (JUDGE.md 6.1).
const path = require('node:path')
const { createRunnerServer } = require('./server')

const instance = process.argv[2] || process.env.JUDGE_INSTANCE || '1'
// systemd gives each instance its own directory (RuntimeDirectory=judge-runner/%i); a test may point JUDGE_SOCKET elsewhere
const socketPath = process.env.JUDGE_SOCKET || path.join('/run/judge-runner', instance, 'sock')

// Why read once and only '1': off unless the unit says so, so a runner that does not ask behaves as before. On, each job
// runs in a child process (childJob.js) and this process never loads Pyodide
const children = process.env.JUDGE_CHILD === '1' ? require('./childJob') : null

const main = async () => {
  const runner = createRunnerServer({
    socketPath,
    log: (m) => console.error(`[judge-runner@${instance}] ${m}`),
    ...(children && { run: children.runJobInChild }),
  })
  await runner.listen()
  console.log(`[judge-runner@${instance}] listening on ${socketPath}`)
  const stop = async () => {
    // Why before close: close waits for the open connection, which waits for the child's job
    if (children) children.killChildren()
    await runner.close()
    process.exit(0)
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
