'use strict'
// Why this file exists: one place that says what the price estimate offers, so the judge, the read route and the web meter import
// from `judge2/hld/price` and not from its internal files (the same habit as load/index.js).
const { buildPriceTable, BILLS } = require('./table')
const { priceDesign, priceKindOf } = require('./cost')

// Why here: the table must have a row for every kind the judge knows. Those are capacity.yaml's kinds plus the two the judge
// treats without a capacity row (a caller drawn outside, an external service); one list, so the judge and a test cannot differ.
const EXTRA_PRICE_KINDS = Object.freeze(['client', 'external_service'])
const requiredPriceKinds = (capacity) => [...Object.keys(capacity.kinds), ...EXTRA_PRICE_KINDS]

module.exports = { buildPriceTable, priceDesign, priceKindOf, requiredPriceKinds, BILLS }
