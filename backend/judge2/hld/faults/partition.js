'use strict'
// Why this file exists: "two zones cannot talk" (a network partition). The drawing says where a zoned part sits but not where
// the nodes of a regional part sit, so this is the minimal version: an arrow between a part in one of the two zones and a part in
// the other stops working; a part with `zone: null` is reachable from everywhere; nobody re-routes. A drawing with no such arrow
// feels nothing, which is the honest answer from the data it has. The engine decides what each cut arrow takes away.
// params: { zones: [zoneA, zoneB], forS: seconds it lasts (default: to the end of the run) }
module.exports = {
  id: 'partition',
  apply(engine, params, at) {
    const { zones, forS } = params
    if (!Array.isArray(zones) || zones.length !== 2) throw new RangeError('partition: zones must be a list of two zones')
    if (forS !== undefined && !(typeof forS === 'number' && Number.isFinite(forS) && forS > 0)) throw new RangeError(`partition: forS must be a number above 0, got ${JSON.stringify(forS)}`)
    engine.cutLink(zones[0], zones[1], at, forS === undefined ? Infinity : at + forS)
  },
}
