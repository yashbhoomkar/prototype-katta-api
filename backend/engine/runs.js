// runs: hands drawings to the new judge one at a time and remembers the results for a while
// in memory on purpose: a run takes about a minute, so after a restart the reader simply sends it again
const http = require('http')
const { randomUUID } = require('crypto')

// longer than the judge's own limit for a run (300 s), so its answer always wins
const JUDGE_TIMEOUT_MS = 330 * 1000
// the judge's largest honest answer is far below this; a cap so a fault there can't fill this process
const MAX_ANSWER = 2 * 1024 * 1024

// a check only reads the drawing
const CHECK_TIMEOUT_MS = 10 * 1000

// one POST to the judge; rejects on anything but a 200 with JSON
// http and not fetch: fetch gives up on an answer after 300 seconds by itself
const askJudge = ({ url, key, path = '/judge', timeoutMs = JUDGE_TIMEOUT_MS }) => (submission) => new Promise((resolve, reject) => {
  const body = JSON.stringify(submission)
  const req = http.request(new URL(path, url), {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Authorization: `Bearer ${key}` },
  }, (res) => {
    const parts = []
    let size = 0
    res.on('data', (part) => {
      size += part.length
      if (size > MAX_ANSWER) req.destroy(new Error('answer too large'))
      else parts.push(part)
    })
    res.on('error', reject)
    res.on('end', () => {
      if (res.statusCode !== 200) return reject(new Error(`judge answered ${res.statusCode}`))
      try {
        resolve(JSON.parse(Buffer.concat(parts).toString('utf8')))
      } catch {
        reject(new Error('judge answer is not JSON'))
      }
    })
  })
  req.setTimeout(timeoutMs, () => req.destroy(new Error('judge did not answer in time')))
  req.on('error', reject)
  req.end(body)
})

// maxWaiting: with about a minute per run, nobody should wait much longer than ten
// maxPassed: a quick run takes seconds and a full one minutes, so quick ones go first; but no run is passed more often than this
// goneMs: a waiting run nobody has asked about for this long is dropped, its reader closed the page (a hidden tab asks once a minute)
// keepMs: how long a finished result can still be fetched
// check: what the judge says about a drawing without running it, so it takes no place in the queue
const createRuns = ({ judge, check = async () => ({ problems: [] }), maxWaiting = 10, maxPassed = 2, goneMs = 150 * 1000, keepMs = 15 * 60 * 1000, now = Date.now, log = console.error }) => {
  const runs = new Map()
  const waiting = []
  let busy = false

  const tidy = () => {
    for (const [id, run] of runs) {
      if (run.state === 'done' && now() - run.doneAt > keepMs) runs.delete(id)
      if (run.state === 'waiting' && now() - run.seenAt > goneMs) {
        waiting.splice(waiting.indexOf(run), 1)
        runs.delete(id)
      }
    }
  }

  // the list stays in the order of play, so `ahead` is always true; a quick run never passes another quick one
  const line = (run) => {
    const isQuick = (one) => one.submission.settings?.quick === true
    let at = waiting.length
    if (isQuick(run)) while (at > 0 && !isQuick(waiting[at - 1]) && waiting[at - 1].passed < maxPassed) at -= 1
    for (const one of waiting.slice(at)) one.passed += 1
    waiting.splice(at, 0, run)
  }

  const next = async () => {
    if (busy) return
    tidy()
    const run = waiting.shift()
    if (!run) return
    busy = true
    run.state = 'running'
    run.startedAt = now()
    try {
      run.result = await judge(run.submission)
    } catch (err) {
      // the reader learns that it was us; the reason is for our log and holds nothing of the drawing
      log(`engine run failed: ${err.message}`)
      run.result = null
    }
    run.submission = null
    run.state = 'done'
    run.doneAt = now()
    busy = false
    next()
  }

  return {
    check,
    // the new run's id, or null when too many wait
    add(submission) {
      tidy()
      if (waiting.length >= maxWaiting) return null
      const run = { id: randomUUID(), state: 'waiting', submission, passed: 0, seenAt: now() }
      runs.set(run.id, run)
      line(run)
      next()
      return run.id
    },
    // what the reader may know, or null for an unknown or forgotten run
    look(id) {
      tidy()
      const run = runs.get(id)
      if (!run) return null
      run.seenAt = now()
      if (run.state === 'waiting') return { state: 'waiting', ahead: waiting.indexOf(run) + 1 }
      if (run.state === 'running') return { state: 'running', seconds: Math.round((now() - run.startedAt) / 1000) }
      return { state: 'done', result: run.result }
    },
  }
}

module.exports = { createRuns, askJudge, CHECK_TIMEOUT_MS }
