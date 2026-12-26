'use strict'
// Why this file exists: the entry point of the compile service (ops/syscode-judge-compiler.service): readers' C++ in, programs
// out, over a Unix socket. It has no database, no setting of the API and no network, and its unit shows it no file but the
// compiler, this code and its own cache.
const fs = require('node:fs')
const path = require('node:path')
const { createRunnerServer } = require('../judge/runner/server')
const { prepare } = require('../judge2/lld/cpp/compile')
const { createCompileService } = require('./service')

const socketPath = process.env.COMPILER_SOCKET
const cacheDir = process.env.COMPILER_CACHE

const main = async () => {
  if (!socketPath || !cacheDir) throw new Error('COMPILER_SOCKET and COMPILER_CACHE must be set')
  const preparedDir = path.join(cacheDir, 'prepared')
  process.env.KATTA_CPP_PREPARED = preparedDir
  // Why before listening: it takes some seconds, and no reader should pay for it
  const { dir } = prepare()
  // Why: every release leaves about 15 MB of an older library here
  for (const name of fs.readdirSync(preparedDir)) if (name !== path.basename(dir)) fs.rmSync(path.join(preparedDir, name), { recursive: true, force: true })
  // Why the message only: a stack or an input could hold a reader's code
  const service = createRunnerServer({
    socketPath, run: createCompileService({ cacheDir: path.join(cacheDir, 'programs') }), log: () => console.error('a compile failed inside the service'),
  })
  await service.listen()
  console.log(`listening on ${socketPath}`)
  const stop = () => process.exit(0)
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
}

main().catch((err) => { console.error(err.message); process.exit(1) })
