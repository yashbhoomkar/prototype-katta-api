// service: the API's side of the judge-runner's Unix socket (JUDGE.md 6.1). The only code that talks to a runner instance.
const net = require('node:net')
const { frame } = require('../judge/runner/frame')

// the answer holds the whole redacted-to-be result of one run (visible tests' logs included, 64 KB each), so it may be large, but it is bounded:
// a runner that went wrong must not be able to make the API buffer without end
const MAX_ANSWER = 16 * 1024 * 1024

// Sends one request ({ attempt, job }) to the runner at socketPath and resolves with its answer ({ status: 'done' | 'busy' | 'error', attempt, result? }).
// Rejects when the runner cannot be reached, closes without a whole answer, answers nonsense, or does not answer within timeoutMs.
// WHY a timeout and destroy: a hung runner must not hold this request (and the instance's slot in the API's bookkeeping) for ever; destroying the socket also
// tells the runner the caller is gone, so it frees its slot (judge/runner/server.js)
// register(abort) hands the caller a way to cut the call short (an account deletion frees the runner at once, JUDGE.md 9.2)
const callRunner = (socketPath, request, { timeoutMs, register = () => {} }) => new Promise((resolve, reject) => {
  // allowHalfOpen: the request is sent and the writing side shut (end), but the answer still has to be read on the same socket
  const sock = net.createConnection({ path: socketPath, allowHalfOpen: true })
  const chunks = []
  let size = 0
  let settled = false
  const done = (fn, value) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    sock.destroy()
    fn(value)
  }
  const timer = setTimeout(() => done(reject, new Error('runner_timeout')), timeoutMs)
  timer.unref()
  register(() => done(reject, new Error('runner_aborted')))
  sock.on('connect', () => sock.end(frame(request)))
  sock.on('error', (err) => done(reject, err))
  // an answer is whole when its length prefix is satisfied; the runner closes right after it, but the prefix is what makes a cut-off answer detectable
  sock.on('data', (chunk) => {
    chunks.push(chunk)
    size += chunk.length
    if (size > MAX_ANSWER + 4) return done(reject, new Error('runner_answer_too_large'))
    const buf = Buffer.concat(chunks)
    if (buf.length < 4) return
    const len = buf.readUInt32BE(0)
    if (len > MAX_ANSWER) return done(reject, new Error('runner_answer_too_large'))
    if (buf.length < 4 + len) return
    try {
      done(resolve, JSON.parse(buf.subarray(4, 4 + len).toString('utf8')))
    } catch (err) {
      done(reject, new Error('runner_bad_answer'))
    }
  })
  sock.on('close', () => done(reject, new Error('runner_closed')))
})

// One cheap reachability probe: connects to the socket and closes at once, sending nothing (so the runner sees a caller that left and does no work).
// WHY it resolves false instead of rejecting: a missing, refused or permission-denied socket are all just "not reachable" to /health, and the
// timeout (default 500 ms) is what stops a stuck runner from holding the health response longer than that.
const probeRunner = (socketPath, timeoutMs = 500) => new Promise((resolve) => {
  const sock = net.createConnection({ path: socketPath })
  let settled = false
  const done = (ok) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    sock.destroy()
    resolve(ok)
  }
  const timer = setTimeout(() => done(false), timeoutMs)
  timer.unref()
  sock.on('connect', () => done(true))
  sock.on('error', () => done(false))
})

// Builds the function /health calls: how many of the sockets accepted a connection, cached for ttlMs.
// WHY the cache and the shared in-flight promise: load balancers and the deploy poll /health often, and each call must not open a socket per runner;
// concurrent callers during a probe share its answer, so a burst costs one round of connects.
const createRunnerReachability = (sockets, { timeoutMs = 500, ttlMs = 5000, now = Date.now, probe = probeRunner } = {}) => {
  let cached = null
  let cachedAt = 0
  let inflight = null
  return () => {
    if (cached !== null && now() - cachedAt < ttlMs) return Promise.resolve(cached)
    if (!inflight) {
      inflight = Promise.all(sockets.map((s) => probe(s, timeoutMs))).then((results) => {
        cached = { runners: sockets.length, reachable: results.filter(Boolean).length }
        cachedAt = now()
        return cached
      }).finally(() => { inflight = null })
    }
    return inflight
  }
}

module.exports = { callRunner, probeRunner, createRunnerReachability }
