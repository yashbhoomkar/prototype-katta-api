// The reference solution's HLD profiles (JUDGE.md 5.7), shared by scripts/hld-profiles.js (writes them) and test/judgeHld.test.js (checks them).
// One helper for both, so the stored numbers and the expected numbers come from the same run.
const path = require('path')
const { getHost } = require('./judgeKit')
const { judgeDesign } = require('../judge/core/judge')
const { compile } = require('../judge/core/profiles')
const { loadComponents } = require('../services/componentStore')
const { loadSolution } = require('./calibration/kit')

const lookup = loadComponents(path.join(__dirname, '..', '..', 'content', 'components.json')).lookup
// the kinds of work a profile counts (the same list models/Judge.js checks), in the order the file is written
const KINDS = ['read', 'write', 'cget', 'cset', 'publish', 'external']
// two decimals: enough to tell 1.94 reads from 2, few enough that a rounding wobble in the traces doesn't rewrite every file
const round = (x) => Math.round(x * 100) / 100

// One profile, per run, by kind. Why with no cache hits (hit 0): the stored profile is the cold one, so the HLD judge charges the reads behind a miss
// with the hit ratio the reader's own design earns, as the code judge does
const byKind = (raw) => {
  const c = compile(raw, () => 0)
  const out = {}
  for (const e of c.events) out[e.t] = (out[e.t] || 0) + e.w
  const kept = {}
  for (const k of KINDS) if (out[k] > 0) kept[k] = round(out[k])
  return kept
}

// Runs the reference design as Submit does and returns { functions: { name: profile }, handler: profile or null }; the handler profile is the mean of the
// reference's consumers, because a reader's design may give the messages to any number of consumers
const referenceProfiles = async (judge) => {
  const sol = loadSolution(judge.slug)
  let raws = null
  const res = await judgeDesign(await getHost(), { judge, canvas: sol.canvas, files: sol.files, mode: 'submit', lookup, options: { onProfiles: (r) => (raws = r) } })
  if (!raws) throw new Error(`${judge.slug}: the reference got ${res.verdict} before the scale stage, so it has no profiles`)
  const functions = {}
  const handlers = []
  for (const [key, raw] of raws) {
    if (raw.kind === 'call') functions[key] = byKind(raw)
    else if (raw.kind === 'handler') handlers.push(byKind(raw))
  }
  let handler = null
  if (handlers.length) {
    handler = {}
    for (const k of KINDS) {
      const v = handlers.reduce((a, h) => a + (h[k] || 0), 0) / handlers.length
      if (v > 0) handler[k] = round(v)
    }
  }
  return { functions, handler }
}

module.exports = { referenceProfiles, lookup }
