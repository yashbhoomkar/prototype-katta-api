'use strict'
// Why this file exists: JUDGE.md 6.1 "The API sends an idle instance { canvas, files, judge } over its Unix socket ...
// an instance that is busy refuses new work with `busy`". A socket on a path is the one thing that crosses
// PrivateNetwork=yes, and it lets the API (a different user, in a shared group) reach this instance and nothing else.
const fs = require('node:fs')
const net = require('node:net')
const { runJob } = require('./job')

// a request is one frame: a 4-byte big-endian length and then JSON. 4 MB is far above a 200 KB set of files.
const MAX_FRAME = 4 * 1024 * 1024

const frame = (obj) => {
  const body = Buffer.from(JSON.stringify(obj))
  const head = Buffer.alloc(4)
  head.writeUInt32BE(body.length)
  return Buffer.concat([head, body])
}

// The runner is the judge of whether it is idle, not the API's memory (JUDGE.md 6.1): `busy` is this flag.
const createRunnerServer = ({ socketPath, pool, backstopMs, log = () => {} }) => {
  let busy = false
  const server = net.createServer((sock) => {
    let chunks = []
    let size = 0
    let handled = false
    const abort = new AbortController()
    // a caller that disconnects before the answer frees the slot at once (the API restarted, or gave up)
    sock.on('close', () => {
      if (busy && handled) abort.abort()
    })
    sock.on('error', () => {})
    sock.on('data', (chunk) => {
      if (handled) return
      chunks.push(chunk)
      size += chunk.length
      if (size > MAX_FRAME + 4) {
        handled = true
        sock.end(frame({ status: 'error', error: 'request_too_large' }))
        return
      }
      const buf = Buffer.concat(chunks)
      if (buf.length < 4) return
      const len = buf.readUInt32BE(0)
      if (len > MAX_FRAME) {
        handled = true
        sock.end(frame({ status: 'error', error: 'request_too_large' }))
        return
      }
      if (buf.length < 4 + len) return
      handled = true
      chunks = []
      handle(sock, buf.subarray(4, 4 + len), abort.signal)
    })
  })

  const handle = async (sock, body, signal) => {
    let request
    try {
      request = JSON.parse(body.toString('utf8'))
    } catch (e) {
      sock.end(frame({ status: 'error', error: 'bad_request' }))
      return
    }
    if (busy) {
      sock.end(frame({ status: 'busy' }))
      return
    }
    busy = true
    try {
      const result = await runJob(pool, request.job || request, { backstopMs, signal })
      // the attempt id is echoed untouched: the API writes a result only if it matches the row's current attempt (JUDGE.md 6.1)
      if (!sock.destroyed) sock.end(frame({ status: 'done', attempt: request.attempt ?? null, result }))
    } catch (e) {
      log(`job failed: ${e && e.stack ? e.stack : e}`)
      if (!sock.destroyed) sock.end(frame({ status: 'error', error: 'judge_failed', attempt: request.attempt ?? null }))
    } finally {
      busy = false
    }
  }

  return {
    server,
    isBusy: () => busy,
    // listens on the path; a leftover socket file of a crashed run is removed first, and the mode is 0660 so only the shared group connects
    listen: () =>
      new Promise((resolve, reject) => {
        try {
          fs.unlinkSync(socketPath)
        } catch (e) {
          if (e.code !== 'ENOENT') return reject(e)
        }
        server.once('error', reject)
        server.listen(socketPath, () => {
          fs.chmodSync(socketPath, 0o660)
          resolve()
        })
      }),
    close: () => new Promise((resolve) => server.close(() => resolve()))
  }
}

module.exports = { createRunnerServer, frame, MAX_FRAME }
