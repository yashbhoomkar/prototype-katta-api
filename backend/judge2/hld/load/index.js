'use strict'
// Why this file exists: one place that says what the load step offers, so the shape rules, the engine and the tests import
// from `judge2/hld/load` and not from its internal files.
const { HldLoadError } = require('./errors')
const { buildCapacity, capacityKindOf, unitsFor, capacityOf } = require('./capacity')
const { withServices } = require('./services')
const { buildProblemSpec, hiddenValue, costRowsFor } = require('./problemSpec')
const { buildDesignGraph, blocksFromComponents } = require('./designGraph')
const { parseYaml, loadProblemSpec, loadDesignGraph } = require('./store')

module.exports = {
  HldLoadError,
  buildCapacity,
  capacityKindOf,
  unitsFor,
  capacityOf,
  withServices,
  buildProblemSpec,
  hiddenValue,
  costRowsFor,
  buildDesignGraph,
  blocksFromComponents,
  parseYaml,
  loadProblemSpec,
  loadDesignGraph,
}
