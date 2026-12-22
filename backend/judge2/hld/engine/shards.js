'use strict'
// Why this file exists: a SQL or document database split into shards is several small databases side by side, and both engines
// (steady and timeline) must lose its nodes the same way. One rule, so a unit-down test and a timeline never disagree.

// Why spread and not stacked: "one unit down" must cost one shard one node, never the whole database, and a zone loss takes a
// share of the nodes from every shard alike (shards are placed over zones the same way). Returns the nodes left in each shard
// after `removed` of them are lost, taken one at a time from the shard that has lost the fewest.
function aliveByShard(shards, perShard, removed) {
  const lost = Math.min(Math.max(0, removed), shards * perShard)
  const each = Math.floor(lost / shards)
  const extra = lost % shards
  return Array.from({ length: shards }, (_, i) => perShard - each - (i < extra ? 1 : 0))
}

// Why two answers: a limit with scope `unit` (reads) is served by every node of the shard, while a limit with scope `shard`
// (writes) is the primary's alone, so it is all or nothing while the shard has any node to promote.
const shardCapacity = (scope, perUnit, alive) => (scope === 'unit' ? perUnit * alive : alive > 0 ? perUnit : 0)

module.exports = { aliveByShard, shardCapacity }
