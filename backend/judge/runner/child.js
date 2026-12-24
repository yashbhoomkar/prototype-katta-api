'use strict'
// Why this file exists: the process one job runs in when JUDGE_CHILD=1 (childJob.js starts it). It takes one job over
// IPC, runs it exactly as the runner itself would (a fresh worker with both backstops) and exits, which returns the memory.
const fs = require('node:fs')
const { runJob } = require('./job')

// Why first and on itself: when memory runs out, in this unit or on the whole server, the kernel must take this process
// and leave the runner and the APIs. A process may raise its own score without privilege; macOS has no such file
try {
  fs.writeFileSync('/proc/self/oom_score_adj', '1000')
} catch {
  // not Linux
}

// Why: a runner that died must not leave its job running with nobody to hear it
process.on('disconnect', () => process.exit(0))

// Why once: one process, one job, so nothing left in memory by one reader's code reaches another
process.once('message', async ({ job, backstopMs }) => {
  // Why caught without a word: an error's text could hold the reader's code
  const result = await runJob(job, { backstopMs }).catch(() => ({ stage: 'judge_error' }))
  // Why exit in the callback: only after the answer has left; and nothing a reader's code left open keeps the process
  process.send({ t: 'result', result }, () => process.exit(0))
})
