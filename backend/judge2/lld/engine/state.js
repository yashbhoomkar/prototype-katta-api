// What is left of a design at one moment, after the faults that happened before it (23 section 6): which units live,
// which dead ones still get traffic, which shards have no primary, what is slow and how warm each cache is.
// Why from the list of events and not stepped: any moment can be asked directly, and the same input gives the same answer.
'use strict'

// Why 3: the clouds' regions have three zones, and units with no zone named are spread over them
const ZONES = 3
const DEFAULT_ZONES = Object.freeze(['a', 'b', 'c'])

// The zones a design can lose: the ones its parts name, else the region's three.
// Why one of the three when none is named: parts spread evenly lose the same in each, so judging one judges all
function zonesOf(design) {
  const named = [...new Set([...design.parts.values()].map((p) => p.zone).filter(Boolean))].sort()
  return named.length ? named : DEFAULT_ZONES.slice(0, 1)
}

// Units each group of `part` loses when `zone` does. Why the worst zone for unnamed units: the reader did not say
// where they are, so the judge assumes the zone that hurts.
function zoneLoss(part, zone) {
  const none = Array(part.groups).fill(0)
  if (part.model.regional) return none
  if (part.zone) return part.zone === zone ? none.map(() => part.perGroup) : none
  // Why whole shards when each has one unit: the shards themselves are what is spread over the zones
  if (part.perGroup === 1) return none.map((_, g) => (g < Math.ceil(part.groups / ZONES) ? 1 : 0))
  return none.map(() => Math.ceil(part.perGroup / ZONES))
}

// The builder of a fault list: faults/<id>.js applyToEngine calls these, so a fault never touches the engine's inside.
function scenario(design) {
  const events = []
  return {
    events,
    // `count` units of one part die at `at` seconds
    lose(name, count, at) {
      const part = design.parts.get(name)
      if (part && !part.model.regional) events.push({ type: 'lose', part: name, lost: Array.from({ length: part.groups }, (_, g) => (g ? 0 : count)), at })
    },
    loseZone(zone, at) {
      for (const part of design.parts.values()) {
        const lost = zoneLoss(part, zone)
        // Why marked: a built-in standby covers a lost zone only when its copies are in other zones
        if (lost.some(Boolean)) events.push({ type: 'lose', part: part.name, lost, at, zone: true })
      }
    },
    slow(name, factor, at) {
      events.push({ type: 'slow', part: name, factor, at })
    },
    flush(name, at) {
      events.push({ type: 'flush', part: name, at })
    },
  }
}

// { parts: Map(name -> { groups: [{ units, dead, primary }], slow, flushedAt }) } at `t` seconds.
// `replace` false: replacements never come (the settled "one unit less" tests ask that).
function stateAt(design, events, t, { replace = true } = {}) {
  const parts = new Map()
  for (const p of design.parts.values()) {
    parts.set(p.name, { groups: Array.from({ length: p.groups }, () => ({ units: p.perGroup, dead: 0, primary: true })), slow: 1, flushedAt: null })
  }
  for (const e of events) {
    if (t < e.at) continue
    const state = parts.get(e.part)
    if (e.type === 'slow') state.slow *= e.factor
    else if (e.type === 'flush') state.flushedAt = e.at
    else {
      const part = design.parts.get(e.part)
      const since = t - e.at
      if (replace && part.replaceS !== null && since >= part.failoverS + part.replaceS) continue
      const standby = part.standby && (!e.zone || part.standby.spansZones) ? part.standby : null
      state.groups.forEach((group, g) => {
        const lost = Math.min(group.units, e.lost[g])
        if (!lost) return
        // Why only a shard with no unit left: a drawn replica takes over as ever (below)
        const covered = standby && lost === group.units
        // Why one unit and no more: the standby holds the data and takes over; it adds no read or write capacity
        if (covered && since >= standby.failoverS) { group.units = 1; return }
        group.units -= lost
        // Why the sooner of the two on a partial loss: a drawn replica never makes the service slower than its own standby
        const wait = covered ? standby.failoverS : standby ? Math.min(standby.failoverS, part.failoverS) : part.failoverS
        // Why still sent to the dead: nothing has noticed yet
        if (since < wait) { group.dead += lost; group.primary = false }
        // Why a primary again only if a unit is left: a replica is promoted, and there must be one
        else group.primary = group.units > 0
      })
    }
  }
  return { parts }
}

module.exports = { scenario, stateAt, zonesOf }
