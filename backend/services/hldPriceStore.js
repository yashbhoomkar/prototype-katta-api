// service: loads the HLD judge's price table once at startup; the body and ETag are built here so a request does no work
// WHY it uses the judge's own loader: the route must serve exactly the table the judge prices with, checked the same way (every row has a
// source and a date, every kind the judge knows has a row), so a bad committed table stops the deploy instead of serving wrong prices
const { createNodeStore } = require('../judge2/hld/load/nodeStore')
const { buildCapacity, parseYaml } = require('../judge2/hld/load')
const { buildPriceTable, requiredPriceKinds } = require('../judge2/hld/price')
const { etagOf } = require('./contentStore')

// store is a ProblemStore (judge2/hld/load/nodeStore.js); a test may hand in one with another prices text
const loadHldPrices = async (store = createNodeStore()) => {
  let table
  try {
    const capacity = buildCapacity(parseYaml(await store.readJudgeText('capacity.yaml'), 'capacity.yaml'))
    table = buildPriceTable(parseYaml(await store.readJudgeText('prices/aws.yaml'), 'prices/aws.yaml'), requiredPriceKinds(capacity))
  } catch (err) {
    // the judge's loaders list every problem at once; fail like the content stores do, naming them
    const problems = err.problems ? err.problems.map((p) => `- ${p.where}: ${p.message}`).join('\n') : `- ${err.message}`
    throw new Error(`HLD price load failed:\n${problems}`)
  }
  const json = JSON.stringify(table)
  return { table, json, etag: etagOf(json) }
}

module.exports = { loadHldPrices }
