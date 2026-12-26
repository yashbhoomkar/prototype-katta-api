'use strict'
// Why this file exists: the API's side of the compile service (backend/compiler): one compile at a time, a short line, and
// a Submit before every Run. The API itself never runs a compiler.
const { callRunner } = require('../../../services/runnerClient')
const { sourcesOf } = require('../cpp/design')
const limits = require('./limits')

const BUSY_TRIES = 10
const BUSY_WAIT_MS = 200

class CompilerBusy extends Error {}

// socket: the service's Unix socket; runner and the numbers are injectable for tests
function createCompiler({ socket, runner = callRunner, maxWaiting = limits.MAX_COMPILES_WAITING, timeoutMs = limits.COMPILER_TIMEOUT_MS }) {
  const waiting = []
  let working = false

  const next = async () => {
    if (working || !waiting.length) return
    working = true
    const { request, resolve, reject } = waiting.shift()
    try {
      let answer = await runner(socket, { attempt: null, job: request }, { timeoutMs })
      // Why asked again: this line is the only one who asks, so a busy service is only just ending a compile we gave up on
      for (let i = 0; answer.status === 'busy' && i < BUSY_TRIES; i++) {
        await new Promise((r) => setTimeout(r, BUSY_WAIT_MS))
        answer = await runner(socket, { attempt: null, job: request }, { timeoutMs })
      }
      if (answer.status !== 'done' || !answer.result || answer.result.bad) throw new Error('compiler_failed')
      resolve(answer.result)
    } catch (err) {
      reject(err)
    } finally {
      working = false
      next()
    }
  }

  // request: { files, parts, cachedOnly? }. Resolves with { ok, programs | errors, cached } or { missing: true }; throws CompilerBusy
  // when the line is full, and another error when the service cannot be reached.
  // Why a Submit goes first and is never refused: it was accepted already, and the runner waits for it
  const compile = (request, { submit = false } = {}) => new Promise((resolve, reject) => {
    if (!submit && waiting.length >= maxWaiting) return reject(new CompilerBusy('compiler_busy'))
    const item = { request, resolve, reject }
    if (submit) waiting.unshift(item)
    else waiting.push(item)
    next()
  })

  return {
    compile,
    // A Submit's canvas and files, compiled for the runner
    compileJob: (job) => compile(sourcesOf(job), { submit: true }),
  }
}

module.exports = { createCompiler, CompilerBusy }
