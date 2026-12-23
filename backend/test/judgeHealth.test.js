// Intent: /health tells the deploy whether the API can really reach its judge runners (connect to each socket), which a file-permission pre-check could not
// prove. It must stay database-free, be cached, and never wait longer than the probe timeout.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const net = require('node:net')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const createApp = require('../app')
const { probeRunner, createRunnerReachability } = require('../services/runnerClient')
const { store, problemStore, componentStore } = require('./helpers')

// a throwaway folder per test so socket paths never collide and are cleaned up
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'jh-'))
// a socket server standing in for a runner: it only has to accept connections
const listen = (sock) => new Promise((resolve) => { const s = net.createServer((c) => c.on('error', () => {})); s.listen(sock, () => resolve(s)) })

test('probe is true for a listening socket and false for a missing one', async () => {
  const dir = tmp(); const sock = path.join(dir, 'a.sock'); const srv = await listen(sock)
  try {
    assert.equal(await probeRunner(sock), true)
    assert.equal(await probeRunner(path.join(dir, 'missing.sock')), false)
  } finally { srv.close() }
})

test('reachability counts reachable sockets and caches the answer for the ttl', async () => {
  const dir = tmp(); const up = path.join(dir, 'up.sock'); const srv = await listen(up)
  let t = 0; let probes = 0
  // a counting probe wrapper proves the cache: a second call inside the ttl must not open sockets
  const check = createRunnerReachability([up, path.join(dir, 'down.sock')], { ttlMs: 1000, now: () => t, probe: (s, ms) => { probes++; return probeRunner(s, ms) } })
  try {
    assert.deepEqual(await check(), { runners: 2, reachable: 1 })
    assert.deepEqual(await check(), { runners: 2, reachable: 1 })
    assert.equal(probes, 2)
    t = 1500
    await check()
    assert.equal(probes, 4)
  } finally { srv.close() }
})

test('/health carries judge counts when the app knows its runner sockets and omits them otherwise', async () => {
  const dir = tmp(); const up = path.join(dir, 'up.sock'); const srv = await listen(up)
  const serve = (options) => new Promise((resolve) => { const s = createApp({ store, problemStore, componentStore, sessionSecret: 'x', quiet: true, ...options }).listen(0, () => resolve(s)) })
  const withRunners = await serve({ judgeSockets: [up, path.join(dir, 'down.sock')] })
  const without = await serve({})
  try {
    const a = await (await fetch(`http://127.0.0.1:${withRunners.address().port}/health`)).json()
    assert.deepEqual(a.judge, { runners: 2, reachable: 1 })
    const b = await (await fetch(`http://127.0.0.1:${without.address().port}/health`)).json()
    assert.equal('judge' in b, false)
  } finally { withRunners.close(); without.close(); srv.close() }
})
