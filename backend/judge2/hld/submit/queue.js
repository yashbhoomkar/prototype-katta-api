'use strict'
// Why this file exists: Submit for HLD is judged on the API's own process (the judge is plain JavaScript, tens to hundreds of ms of CPU
// per drawing: no sandbox, because no reader code runs, 21 section 6.3), so "the queue" is a line in memory: jobs run one after another,
// and a reader may have only one in the line (21 section 11: "one at a time"). It is memory, not the database, on purpose: a job lives for
// well under a second, a restart loses only a Submit the reader has not yet seen an answer to (and which used no quota, because quota is
// counted after the work), and the reader presses again. The old judge needs a database queue only because its runs last seconds in
// separate processes. The app runs as one process (ops/DEPLOY.md), the same fact the rate limiters rely on.

// Why a class with a code: the route turns each refusal into its own answer (429 pending, 503 busy) without comparing strings of messages
class QueueRefusal extends Error {
  constructor(code) {
    super(code)
    this.name = 'QueueRefusal'
    this.code = code
  }
}

// Why setImmediate between jobs: judging is synchronous CPU; yielding once per job lets requests (sign-in, the reader's other saves) be
// served between two Submits instead of waiting behind the whole line
const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve))

// maxWaiting: how many jobs may wait to start (the running one is not counted)
function createHldQueue({ maxWaiting }) {
  // readers with a job waiting or running; the keys are strings so an ObjectId and its text are the same reader
  const active = new Set()
  let waiting = 0
  let tail = Promise.resolve()

  const key = (userId) => String(userId)

  return {
    // Why a plain read: lets the route refuse a reader's second Submit before it parses or checks anything else
    has: (userId) => active.has(key(userId)),
    // job: () => Promise. Refuses with QueueRefusal('pending') when this reader already has a job in the line, and QueueRefusal('busy')
    // when the line is full. The reader stays "in the line" until the job (the judging and the saving) has finished.
    enqueue(userId, job) {
      const k = key(userId)
      if (active.has(k)) throw new QueueRefusal('pending')
      if (waiting >= maxWaiting) throw new QueueRefusal('busy')
      active.add(k)
      waiting += 1
      const result = tail.then(async () => {
        waiting -= 1
        await yieldToLoop()
        return job()
      })
      // Why a swallowed copy as the tail: one failed job must not stop the jobs behind it
      tail = result.then(() => {}, () => {})
      // Why finally on a branch: the reader is freed whether the job worked or threw, and the caller still gets the job's own outcome
      return result.finally(() => active.delete(k))
    },
    // for tests and health: how many jobs have not started
    waiting: () => waiting,
  }
}

module.exports = { createHldQueue, QueueRefusal }
