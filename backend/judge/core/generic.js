'use strict'
// Why this file exists: JUDGE.md 8.9. Most of what a problem's hidden tests check is not about the problem at all: a design must survive a restart, an
// emptied cache, a client that retries and a queue that delivers twice, whatever it sells. Writing those tests by hand in every problem repeats work and
// lets problems drift, so the judge derives them from each problem's own visible scenarios, and the judge file only marks what the derivation cannot know
// (which functions are safe to retry, which topics deliver at least once). The same goes for the five scale tests nearly every problem asks for.
// Pure functions of the judge file (no Python, no Node-only APIs), so the browser's Run and the server's Submit list the same tests.
const { stepKind } = require('./steps')

// the two groups a test belongs to; the page shows them apart (JUDGE.md 8.9)
const GENERIC = 'generic'
const PROBLEM = 'problem'

// the derived correctness tests, in the order they run (and so the order a first failure is found in): one kind after the other, each over every visible scenario
const KINDS = ['restart', 'cacheFlush', 'retry', 'duplicate']

// Why defaults live here and not in each judge file: they are the same five tests everywhere, and a problem tunes the number it needs (JUDGE.md 8.9)
const SCALE_DEFAULTS = { peak: 1, rush: 3, headroom: 2, oneDown: 1, zoneDown: 1 }

// Why these defaults live here and are tunable: the same two chaos tests suit nearly every problem (JUDGE.md 8.10). A part dies at the peak for 20 s and users must
// see almost nothing (errors back under 1 % within 10 s); the busiest store runs 5 x slower for 20 s and the queues behind it must be empty 20 s after it recovers.
const CHAOS_DEFAULTS = { partDies: { maxErrorRate: 0.01, recoverWithinS: 10 }, slowStore: { factor: 5, forS: 20, drainWithinS: 20 } }
// when the generic chaos events start: late enough that the design is in its steady state first
const CHAOS_AT = 20

// is this switch on? Everything is on unless the judge file's `generic` block says `false` for it
const enabled = (judge, key) => !(judge.generic && judge.generic[key] === false)

// Why a reference by name for the retry's expectation: the repeat must return what the first call returned, and a step can only say "the same as the result
// remembered as X" (scenario.js resolves it), so the first call is given a name when it has none. The underscore keeps it clear of the names a problem writes.
const RETRY_NAME = (n) => `_retry${n}`

// does a step expect the last call to fail with a UserError? ({ error: ... }, JUDGE.md 5.3.1)
const expectsError = (step) => step && stepKind(step).kind === 'expect' && step.expect !== null && typeof step.expect === 'object' && Object.hasOwn(step.expect, 'error')

// Where the "final checks" of a scenario begin: the last step that reads (a call, an expect_query or a deliver), because everything the scenario did before it is
// what a restart or an emptied cache must not lose. Returns -1 when no call comes before it: a scenario that is one call and its checks has nothing yet to lose.
// Why not "just before the last expect": an expect looks at the result of the call before it, so a restart there would test nothing.
const finalChecksAt = (steps) => {
  let last = -1
  steps.forEach((s, i) => {
    const kind = stepKind(s).kind
    if (kind === 'call' || kind === 'expect_query' || kind === 'deliver') last = i
  })
  if (last <= 0) return -1
  return steps.slice(0, last).some((s) => stepKind(s).kind === 'call') ? last : -1
}

// the scenario with a fault step put before its final checks (restart or cache flush)
const withFaultBeforeFinalChecks = (steps, fault) => {
  const at = finalChecksAt(steps)
  return at < 0 ? null : [...steps.slice(0, at), { fault }, ...steps.slice(at)]
}

// Every call to an idempotent function repeated with the same arguments straight after it; the repeat must return what the first call returned, and every later
// check is the scenario's own, unchanged (so "the card was charged once" now proves the repeat did not charge again). Null when the scenario calls none.
const withRetries = (steps, idempotent) => {
  const out = []
  let named = 0
  let changed = false
  for (let i = 0; i < steps.length; i++) {
    let step = steps[i]
    if (stepKind(step).kind !== 'call' || !idempotent.has(step.call)) {
      out.push(step)
      continue
    }
    changed = true
    const next = steps[i + 1]
    // the scenario's own expect for this call stays directly after it, so the first call is judged exactly as before
    const own = next && stepKind(next).kind === 'expect' ? next : null
    if (own && expectsError(own)) {
      // a call that fails the same way every time: the repeat must fail with the same error
      out.push(step, own, { call: step.call, args: step.args }, { expect: own.expect })
      i += 1
      continue
    }
    if (!step.as) step = { ...step, as: RETRY_NAME(++named) }
    out.push(step)
    if (own) {
      out.push(own)
      i += 1
    }
    out.push({ call: step.call, args: step.args }, { expect: `$${step.as}` })
  }
  return changed ? out : null
}

// every publish to an at-least-once topic delivered twice: the fault is switched on before the first step and stays on, so each message the scenario's
// `deliver` steps hand out is handled twice and the scenario's checks are unchanged. Null when the scenario never delivers or already scripts the fault.
const withDuplicateDelivery = (steps, topics) => {
  if (!steps.some((s) => stepKind(s).kind === 'deliver')) return null
  const scripted = new Set(steps.filter((s) => s.fault === 'duplicate_delivery').map((s) => s.topic))
  const faults = topics.filter((t) => !scripted.has(t)).map((topic) => ({ fault: 'duplicate_delivery', topic }))
  return faults.length ? [...faults, ...steps] : null
}

// The hidden tests the judge derives from the visible correctness scenarios of a judge file (the full file or the public one: both hold `functions` and `topics`).
//   visible: the problem's visible correctness tests, with their steps
// Returns [{ id, title, hidden: true, group: 'generic', steps }], deterministic: the same file gives the same list in the same order.
const genericTests = (judge, visible) => {
  const idempotent = new Set((judge.functions || []).filter((f) => f.idempotent === true).map((f) => f.name))
  const topics = (judge.topics || []).filter((t) => t.atLeastOnce === true).map((t) => t.name)
  const make = (key, id, title, build) =>
    enabled(judge, key)
      ? visible.flatMap((t) => {
          const steps = build(t.steps)
          return steps ? [{ id: `generic-${id}-${t.id}`, title: `generic: ${title} (from ${t.title})`, hidden: true, group: GENERIC, steps }] : []
        })
      : []
  return [
    ...make('restart', 'restart', 'survives restart', (s) => withFaultBeforeFinalChecks(s, 'restart_services')),
    ...make('cacheFlush', 'flush', 'survives cache flush', (s) => withFaultBeforeFinalChecks(s, 'flush_caches')),
    ...make('retry', 'retry', 'retry applied once', (s) => (idempotent.size ? withRetries(s, idempotent) : null)),
    ...make('duplicate', 'duplicate', 'duplicate delivery handled once', (s) => (topics.length ? withDuplicateDelivery(s, topics) : null))
  ]
}

// The scale tests of a judge file: its own `scale` array when it has one (even an empty one: the problem chose), else the generic five, tuned by `generic.scale`
// (a number sets that test's figure, `false` leaves the test out, `false` for the whole block leaves all five out) (JUDGE.md 8.9). Generic ones are marked as such.
const scaleOf = (judge) => {
  if (Array.isArray(judge.scale)) return judge.scale
  return [...scaleDefaults(judge), ...chaosDefaults(judge)]
}

// The two generic chaos tests (JUDGE.md 8.10), tuned by `generic.chaos`: `false` leaves both out, `partDies` / `slowStore` set to `false` leave that one out and to an object tune its figures
const chaosDefaults = (judge) => {
  const set = judge.generic && judge.generic.chaos
  if (set === false) return []
  const own = set || {}
  const tests = []
  if (own.partDies !== false) {
    const d = { ...CHAOS_DEFAULTS.partDies, ...(own.partDies || {}) }
    tests.push({ id: 'part-dies', title: 'generic: a part dies at peak', kind: 'chaos', events: [{ at: CHAOS_AT, until: CHAOS_AT + 20, kind: 'kill', target: 'each_part' }], pass: { maxErrorRate: d.maxErrorRate, recoverWithinS: d.recoverWithinS } })
  }
  if (own.slowStore !== false) {
    const d = { ...CHAOS_DEFAULTS.slowStore, ...(own.slowStore || {}) }
    tests.push({ id: 'slow-store', title: 'generic: the busiest database slows down', kind: 'chaos', hidden: true, events: [{ at: CHAOS_AT, until: CHAOS_AT + d.forS, kind: 'slow', target: 'busiest_store', factor: d.factor }], pass: { drainWithinS: d.drainWithinS } })
  }
  return tests.map((t) => ({ ...t, group: GENERIC }))
}

// the generic five load, stress and failure tests (JUDGE.md 8.9)
const scaleDefaults = (judge) => {
  const set = judge.generic && judge.generic.scale
  if (set === false) return []
  const n = { ...SCALE_DEFAULTS, ...(set || {}) }
  const tests = [
    n.peak !== false && { id: 'peak', title: 'generic: peak load', kind: 'load', scale: n.peak },
    n.rush !== false && { id: 'rush-hour', title: 'generic: rush-hour load', kind: 'load', scale: n.rush, hidden: true },
    n.headroom !== false && { id: 'headroom', title: 'generic: headroom stress', kind: 'stress', minHeadroom: n.headroom },
    n.oneDown !== false && { id: 'one-down', title: 'generic: one part down', kind: 'failure', remove: 'each_part', scale: n.oneDown },
    n.zoneDown !== false && { id: 'zone-down', title: 'generic: one zone down', kind: 'failure', remove: 'each_zone', scale: n.zoneDown, hidden: true }
  ]
  return tests.filter(Boolean).map((t) => ({ ...t, group: GENERIC }))
}

module.exports = { genericTests, scaleOf, GENERIC, PROBLEM, KINDS, SCALE_DEFAULTS, CHAOS_DEFAULTS, CHAOS_AT }
