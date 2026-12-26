'use strict'
// Why this file exists: H-G09 (headroom) asks "raise the load until something breaks; the breaking point must be at least 2 x",
// and the reader's result screen wants the number and the part that breaks first. The judge must find it the same way every time.
const { analyseLoad, busier } = require('./steady')
const { HELD_LIMIT } = require('./held')

// Why 9 decimals: the costs step rounds its counts to 12, so 1 / busy carries a few e-12 of noise; 9 decimals is far finer than
// any verdict needs and prints as the round number a reader expects (3.3, not 3.300000000003)
const round9 = (x) => Math.round(x * 1e9) / 1e9

// Why a closed form and not a search: every demand in the steady engine is the endpoint rate times the multiplier times a fixed
// count, and every capacity is fixed, so a part's busy share is EXACTLY proportional to the multiplier (the hot key's rate scales
// with it too). The multiplier at which a part reaches 100 % is therefore 1 / its busy share at 1 x, with no iteration and no
// tolerance, and the largest busy share at 1 x names the part that breaks first. (The timeline engine is not linear; this helper
// is for the steady one only.)
// `scenario` may carry a hot key and removed units, which stay as they are; its own multiplier is ignored, since it is the unknown.
// A lost shard of a split database (`lost`) counts as a part with nothing left, for the share of the keys it held.
// Returns { multiplier, part, limit, hotUnit, shared? }: the load multiple at which `part` first passes 100 % busy on `limit` (hotUnit:
// true when it is the hot key's own unit that breaks). multiplier 0: a part with no units left is asked for something.
// multiplier null: nothing is asked of any part, so nothing ever breaks.
function breakingPoint(input, scenario) {
  const load = analyseLoad(input, { ...scenario, multiplier: 1 })
  let worst = null
  for (const { part, groups, held } of load.parts) {
    // Why taken as proportional too: the waits grow with load, so the true point is a little lower than 1 / busy
    if (held && held.busy > (worst?.busy ?? 0)) worst = { busy: held.busy, group: {}, part: part.id, limit: HELD_LIMIT, hotUnit: false, shared: false, down: false, waitingFor: held.waitingFor }
    for (const g of groups.values()) {
      // Why only the hot key for a store that grows: more load just adds slices; one file's requests are what cannot move
      const busy = g.grows && !g.down ? (g.hotUnit?.busy ?? 0) : g.busy
      const hotUnit = (g.hotUnit?.busy ?? 0) > (g.grows ? 0 : g.aggBusy)
      // a shared pool, a function cap and a down part all show up as the group's busy share, so one comparison covers them
      // Why `shared`: the message must say that reads and writes add up on one node (two or more limits have a part in it)
      const shared = [...groups.values()].filter((o) => o.nodeShare > 0).length > 1
      if (busier(g, busy, worst?.group ?? null, worst?.busy)) worst = { busy, group: g, part: part.id, limit: g.limit, hotUnit, shared, down: (g.down || g.lost === true) && g.demand > 0 }
    }
  }
  if (worst === null || worst.busy <= 0) return { multiplier: null, part: null, limit: null, hotUnit: false }
  return { multiplier: worst.down ? 0 : round9(1 / worst.busy), part: worst.part, limit: worst.limit, hotUnit: worst.hotUnit, ...(worst.shared && { shared: true }), ...(worst.waitingFor && { waitingFor: worst.waitingFor }) }
}

module.exports = { breakingPoint }
