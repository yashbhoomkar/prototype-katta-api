'use strict'
// Why this file exists: the entry point systemd runs for each judge-runner instance (ops/judge-runner@.service). It
// reads nothing but its own instance name: no database, no session secret, no network (JUDGE.md 6.1).
const path = require('node:path')
const { WorkerPool } = require('./pool')
const { createRunnerServer } = require('./server')

const instance = process.argv[2] || process.env.JUDGE_INSTANCE || '1'
// systemd gives each instance its own directory (RuntimeDirectory=judge-runner/%i); a test may point JUDGE_SOCKET elsewhere
const socketPath = process.env.JUDGE_SOCKET || path.join('/run/judge-runner', instance, 'sock')

const main = async () => {
  const pool = new WorkerPool()
  const runner = createRunnerServer({ socketPath, pool, log: (m) => console.error(`[judge-runner@${instance}] ${m}`) })
  await runner.listen()
  // the spare worker loads Pyodide now, so the first submission does not wait for it
  pool.warm().catch((e) => console.error(`[judge-runner@${instance}] spare worker failed: ${e}`))
  console.log(`[judge-runner@${instance}] listening on ${socketPath}`)
  const stop = async () => {
    pool.close()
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
