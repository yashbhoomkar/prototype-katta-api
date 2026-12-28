// tests: the twin recordings of the compute and messaging parts (test/twins/<product>): our part answers as the real
// product did when it was recorded, except where the product's differences.yaml says so.
const path = require('node:path')
const { twinTests } = require('./twins/pyCases')

// Why a list and one file: each product costs a second or two, and one Python runtime serves all of them
const PRODUCTS = ['aws-lambda', 'realtime', 'file-storage', 'http']

for (const product of PRODUCTS) {
  const { compare } = require(`./twins/${product}/ours`)
  twinTests(product, compare, path.join(__dirname, 'twins', product, 'differences.yaml'))
}
