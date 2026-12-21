'use strict'
// Why this file exists: "a part dies" (H-G14) and "one unit down" (H-G12) are the same fault with a different size: it takes units
// out of a part (one copy, one node, one replica, or all of them). The engine does the rest (dead units fail requests until a health
// check removes them; a SQL primary triggers failover); this file only says which units and when.
// params: { part | role, units: a whole number | 'all' (default 1), which: 'primary' | 'replica' (default 'primary') }
// `which` matters only for a store with a primary: the default is the primary because that is the worst case a design must survive.
module.exports = {
  id: 'kill',
  apply(engine, params, at) {
    const ids = engine.select(params)
    const units = params.units ?? 1
    if (units !== 'all' && !(Number.isInteger(units) && units >= 1)) throw new RangeError(`kill: units must be a whole number from 1 or "all", got ${JSON.stringify(units)}`)
    for (const id of ids) {
      // 'all' is the part's own unit count, so the whole part is gone
      const n = units === 'all' ? engine.parts.find((p) => p.id === id).units : units
      engine.loseUnits(id, n, at, { which: params.which })
    }
  },
}
