'use strict'
// Why this file exists: 23 section 8 rule 5: every solution of a problem against every LLD test, expected against actual,
// through Pyodide in Node and through the runner's worker, which must give identical results. Each design goes through
// the same input checks and the same job function as a Submit.
const os = require('node:os')
const path = require('node:path')
const { Worker } = require('node:worker_threads')
const { loadDesigns } = require('./designs')
const { compareDesign, firstDifference, witnessProblems } = require('./compare')
const { createLldProblems, DEFAULT_ROOT } = require('../submit/problems')
const { checkCanvas, checkFiles } = require('../submit/input')
const { runJob } = require('../../../judge/runner/job')
const limits = require('../submit/limits')

// Why four at most: each lane holds two interpreters' worth of memory
const defaultJobs = () => Math.min(4, os.availableParallelism())
// Why longer than a Submit's: the lanes share the machine, and a slow machine must not read as a wrong design
const BACKSTOP_MS = 2 * limits.BACKSTOP_MS

// One lane: a thread with its own Node runtime, asked one job at a time
function openLane() {
  const thread = new Worker(path.join(__dirname, 'nodeLane.js'))
  const ask = (job) => new Promise((resolve, reject) => {
    const failed = (e) => reject(e instanceof Error ? e : new Error(`the Node lane ended (${e})`))
    thread.once('error', failed)
    thread.once('exit', failed)
    thread.once('message', (m) => {
      thread.off('error', failed)
      thread.off('exit', failed)
      if (m.error) reject(new Error(m.error))
      else resolve(m.result)
    })
    thread.postMessage(job)
  })
  return { ask, close: () => thread.terminate() }
}

// The job of one design, through Submit's own checks of the drawing and the files
async function jobOf(problem, designs, name) {
  const { canvas, files, language } = designs.design(name)
  const drawing = checkCanvas(canvas)
  const upload = checkFiles(files, language)
  if (drawing.error || upload.error) throw new Error(`${name} would be refused by Submit: ${drawing.error || upload.error}`)
  // Why put back: the input check drops `component` from what a reader sends, and Submit then sets it itself from the
  // drawing's kind (submit/drawing.js)
  const components = new Map(canvas.parts.map((p) => [p.id, p.component]))
  const parts = drawing.canvas.parts.map((p) => (components.get(p.id) ? { ...p, component: components.get(p.id) } : p))
  const job = { kind: 'lld', data: problem.data, canvas: { ...drawing.canvas, parts }, files: upload.files }
  if (language === 'python') return job
  // Why required here: only a problem with C++ designs needs the compiler
  const compiled = await require('../cpp/design').compileCanvas(job)
  if (!compiled.ok) throw new Error(`${name} does not compile:\n${compiled.errors.map((e) => `  ${e.file}:${e.line ?? ''} ${e.message}`).join('\n')}`)
  return { ...job, language, programs: compiled.programs }
}

async function judgeBoth(lane, job) {
  const started = Date.now()
  const node = await lane.ask(job)
  const middle = Date.now()
  const runner = await runJob(job, { backstopMs: BACKSTOP_MS })
  return { node, runner, nodeMs: middle - started, runnerMs: Date.now() - middle }
}

// The designs of one problem that the i-th of n parts judges.
// Why every n-th and not two blocks: each part then has its share of the slow designs
const partOf = (names, [i, n], before) => names.filter((_, k) => (before + k) % n === i - 1)

// -> { ok, rows: [{ name, verdict, expected, same, seconds, problems }], problems: [problem-wide differences] }
// only: design names to judge (tests); part: [i, n] judges the i-th of n parts (CI, one step each). The witness check
// reads every expectation either way. before: how many designs the problems before this one have, so that the parts go on
// counting: started anew for each problem, the first part would get a design of every problem and the last one almost none.
async function calibrate(slug, { root = DEFAULT_ROOT, jobs = defaultJobs(), only = null, part = [1, 1], before = 0 } = {}) {
  const problem = createLldProblems({ root }).load(slug)
  if (!problem) throw new Error(`${slug} has no LLD files`)
  const designs = loadDesigns(slug, { root })
  const names = only || partOf(designs.names, part, before)
  const rows = new Array(names.length)
  let next = 0
  const lanes = Array.from({ length: Math.max(1, Math.min(jobs, names.length)) }, openLane)
  try {
    await Promise.all(lanes.map(async (lane) => {
      for (let i = next++; i < names.length; i = next++) {
        const name = names[i]
        const out = await judgeBoth(lane, await jobOf(problem, designs, name))
        const expected = designs.expectedOf(name)
        const problems = compareDesign(name, expected, out.node, designs.sized(name))
        const differs = firstDifference(out.node, out.runner)
        if (differs) problems.push(`the runner's result differs from Node's at ${differs}`)
        rows[i] = {
          name, verdict: out.node.verdict, expected: name.startsWith('correct/') ? 'Accepted' : expected && expected.verdict,
          same: !differs, seconds: { node: out.nodeMs / 1000, runner: out.runnerMs / 1000 }, problems,
        }
      }
    }))
  } finally {
    await Promise.all(lanes.map((l) => l.close()))
  }
  const whole = witnessProblems(designs.expected, [...problem.data.visible, ...problem.data.hidden], problem.data.lld)
  for (const name of Object.keys(designs.expected)) if (!designs.names.includes(name)) whole.push(`calibration.yaml expects ${name}, which is not a design`)
  return { ok: !whole.length && rows.every((r) => !r.problems.length), rows, problems: whole, designs: designs.names.length }
}

module.exports = { calibrate, partOf, defaultJobs }
