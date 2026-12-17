'use strict'
// Why this file exists: JUDGE.md 6.1 "A fresh worker thread for every submission ... One spare worker is started ahead,
// so readers don't wait for Pyodide to load (about 1-2 s)". Fresh means nothing a reader leaves in memory or in Python's
// state reaches the next reader, and the memory limit measures only this submission.
const { WorkerHost } = require('./workerHost')

class WorkerPool {
  // reuse: tests only. Production never reuses a worker; a test may, to avoid loading Pyodide for every case.
  constructor({ reuse = false, hostOptions = {} } = {}) {
    this.reuse = reuse
    this.hostOptions = hostOptions
    this.spare = null
    this.idle = []
    this.closed = false
  }

  spawn() {
    const host = new WorkerHost(this.hostOptions)
    return host
  }

  // starts the spare early (at runner start), so the first reader does not wait either
  warm() {
    if (!this.spare && !this.closed) this.spare = this.spawn()
    return this.spare.ready
  }

  // hands out a worker that has loaded Pyodide and starts the next spare at once
  async acquire() {
    if (this.closed) throw new Error('the pool is closed')
    let host = this.idle.pop() || this.spare || this.spawn()
    if (host === this.spare) this.spare = null
    if (!this.closed && !this.spare) this.spare = this.spawn()
    try {
      await host.ready
    } catch (e) {
      host.terminate('failed')
      // the spare that was meant to be ready failed to start; try once with a new worker so one bad start does not fail a reader
      host = this.spawn()
      await host.ready
    }
    return host
  }

  // a used worker is thrown away (fresh worker per submission), except in tests with reuse
  release(host) {
    if (this.reuse && !host.gone && !this.closed) this.idle.push(host)
    else host.terminate('released')
  }

  close() {
    this.closed = true
    for (const h of [this.spare, ...this.idle]) if (h) h.terminate('closed')
    this.spare = null
    this.idle = []
  }
}

module.exports = { WorkerPool }
