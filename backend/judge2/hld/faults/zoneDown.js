'use strict'
// Why this file exists: "one zone down" (H-G13): everything that sits in a zone is gone at once. A part with a zone sits in that
// zone only, so it loses all its units. A part with `zone: null` is a managed regional service spread over every zone (21 section 13,
// row 24), so it loses 1/n of its units, n being the zones of the drawing, rounded UP (a single node of a regional part lives in one
// zone, so it can be the one lost). A store with a primary loses its primary in that share: the worst case, not the lucky one.
// Zones that hold no part are not zones of the drawing (the engine lists only the ones that do), so naming one is a mistake.
// params: { zone }
module.exports = {
  id: 'zone_down',
  apply(engine, params, at) {
    const { zone } = params
    if (!engine.zones.includes(zone)) throw new RangeError(`zone_down: "${zone}" is not a zone of this drawing (${engine.zones.join(', ') || 'no part has a zone'})`)
    for (const p of engine.parts) {
      if (p.zone === zone) engine.loseUnits(p.id, p.units, at, { which: 'primary' })
      else if (p.zone === null) engine.loseUnits(p.id, Math.ceil(p.units / engine.zones.length), at, { which: 'primary' })
    }
  },
}
