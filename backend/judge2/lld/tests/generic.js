// The generic test rows of one problem (23-LLD-JUDGE-PLAN.md section 7.1): each entry of generic.yaml with a
// transformer or a generating kind becomes a row whose `runs` are its concrete tests. L-G01 and L-G02 are made by
// contract/shapes.js, L-G03 and L-G13 are properties of every world.
// Why one row per id (and visibility): the reader sees "Restart: passed or failed", not one line per visible test, and
// a hidden row can then show its title only.
'use strict'

const { GENERIC, settingsFor, skipFor } = require('../load/genericTests')
const { TRANSFORMERS } = require('../transformers')
const { getKind } = require('.')

// The groups [{ visibility, runs, needs?, none }] of one entry. Why `none`: what to say when nothing can be made
function groupsOf(entry, ctx, settings) {
  if (entry.transformer) {
    const t = TRANSFORMERS[entry.transformer]
    // Why visible tests without at_once: the plan makes L-G04 to L-G09 and L-G12 from the visible tests; a race has no
    // one order to put a fault into
    const made = ctx.visible
      .filter((test) => test.atOnceIndex === null && t.appliesTo(test, ctx.problem))
      .flatMap((test) => t.transform(test, { problem: ctx.problem, settings }))
    // Why the first reason when nothing was made: it says why, better than "nothing applies"
    const reason = (made.find((m) => m.skip) || {}).skip
    return [{ visibility: entry.shown, runs: made.filter((m) => !m.skip), needs: t.needs, none: reason || 'no visible test has a request this test applies to' }]
  }
  // Why `shown`: a kind that makes its own rows takes their visibility from the entry
  return getKind(entry.kind).generate({ ...ctx, settings, shown: entry.shown })
}

// ctx: { problem, lld, visible: the normalized visible problem tests, endpoints (endpointIndex), seed, hasModel,
// errors (a generating kind adds what stops this problem from loading) }.
function genericTests(ctx) {
  const out = []
  for (const entry of GENERIC) {
    if (entry.from_description || entry.always_on) continue
    const skip = skipFor(ctx.lld, entry.id)
    for (const group of skip ? [{ visibility: entry.shown, runs: [] }] : groupsOf(entry, ctx, settingsFor(ctx.lld, entry.id))) {
      // Why only for L-G17 and only when the problem promises nothing: no other test may pass with a failure in it
      const noteOnly = entry.transformer === 'old_reads' && !settingsFor(ctx.lld, entry.id).own_writes
      const why = skip || group.skip || (group.runs.length ? undefined : group.none)
      out.push({
        id: entry.id,
        title: entry.title,
        why: entry.why,
        kind: entry.kind || 'example',
        layer: 'L-G',
        generic: entry.id,
        visibility: group.visibility,
        // Why from the entry: L-G14 judges the design (stage 5), not the answers (stage 4)
        stage: entry.stage || 'behaviour',
        endpoints: [...new Set(group.runs.flatMap((r) => r.endpoints))],
        runs: group.runs,
        ...(group.needs ? { needs: group.needs } : {}),
        ...(noteOnly ? { noteOnly: true } : {}),
        ...(why ? { skip: why } : {}),
      })
    }
  }
  return out
}

module.exports = { genericTests }
