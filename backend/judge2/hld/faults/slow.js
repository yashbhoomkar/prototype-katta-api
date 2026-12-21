'use strict'
// Why this file exists: "the busiest store runs 5 x slower for 60 s" (H-G15). A slow part does less work per second AND each
// request takes longer, so a part that was fine at 30 % busy can be over 100 % busy with the same traffic. The engine applies both.
// params: { part | role, factor: above 1, forS: seconds it lasts (default: to the end of the run) }
module.exports = {
  id: 'slow',
  apply(engine, params, at) {
    const { factor, forS } = params
    if (typeof factor !== 'number' || !Number.isFinite(factor) || factor <= 1) throw new RangeError(`slow: factor must be a number above 1 (x times slower), got ${JSON.stringify(factor)}`)
    if (forS !== undefined && !(typeof forS === 'number' && Number.isFinite(forS) && forS > 0)) throw new RangeError(`slow: forS must be a number above 0, got ${JSON.stringify(forS)}`)
    for (const id of engine.select(params)) engine.slowdown(id, factor, at, forS === undefined ? Infinity : at + forS)
  },
}
