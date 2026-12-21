// service: loads the HLD judge's price tables once at startup; each body and ETag is built here so a request does no work
// WHY it uses the judge's own loader: the route must serve exactly the tables the judge prices with, checked the same way (every row has a
// source and a date, every kind the judge knows has a row), so a bad committed table stops the deploy instead of serving wrong prices
const { createNodeStore } = require('../judge2/hld/load/nodeStore')
const { buildCapacity, parseYaml } = require('../judge2/hld/load')
const { buildPriceTable, requiredPriceKinds } = require('../judge2/hld/price')
const { etagOf } = require('./contentStore')

// Why a list: one table per cloud (22 section 10, H9b); AWS is first and is the default, because the judge's base cost reads it.
// Google Cloud joins in its own PR.
const PRICE_CLOUDS = Object.freeze(['aws', 'azure'])
const DEFAULT_CLOUD = 'aws'

// store is a ProblemStore (judge2/hld/load/nodeStore.js); a test may hand in one with other prices texts
// Returns { table, json, etag } of the default (AWS) table, as before, and `clouds`: the same three for every cloud, by its id
const loadHldPrices = async (store = createNodeStore()) => {
  const clouds = {}
  const failed = []
  let capacity
  try {
    capacity = buildCapacity(parseYaml(await store.readJudgeText('capacity.yaml'), 'capacity.yaml'))
  } catch (err) {
    throw new Error(`HLD price load failed:\n- ${err.message}`)
  }
  // Why every table is tried before failing: one start names every problem in every table, like the content stores do
  for (const cloud of PRICE_CLOUDS) {
    const name = `prices/${cloud}.yaml`
    try {
      const table = buildPriceTable(parseYaml(await store.readJudgeText(name), name), requiredPriceKinds(capacity))
      if (table.cloud !== cloud) throw new Error(`${name} says cloud: ${table.cloud}`)
      const json = JSON.stringify(table)
      clouds[cloud] = { table, json, etag: etagOf(json) }
    } catch (err) {
      failed.push(...(err.problems ? err.problems.map((p) => `- ${name} ${p.where}: ${p.message}`) : [`- ${name}: ${err.message}`]))
    }
  }
  if (failed.length) throw new Error(`HLD price load failed:\n${failed.join('\n')}`)
  return { ...clouds[DEFAULT_CLOUD], clouds }
}

module.exports = { loadHldPrices, PRICE_CLOUDS, DEFAULT_CLOUD }
