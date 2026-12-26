'use strict'
// Why this file exists, and why it is separate: the HLD judge's modules must run in the browser, where there is no `fs`. The
// one Node implementation of the ProblemStore (and the capacity file read) lives here, in a file only tests and scripts
// require, so no judge module imports `fs` and a bundler never pulls it into the browser build.
const fs = require('fs')
const path = require('path')

// the problems folder at the repository root, four levels above backend/judge2/hld/load (load, hld, judge2, backend)
const DEFAULT_ROOT = path.join(__dirname, '..', '..', '..', '..', 'content', 'problems2')
const CAPACITY_FILE = path.join(__dirname, '..', 'capacity.yaml')
// Why a path of its own: the price table is one file per cloud under prices/. The judge's base cost reads AWS; the meter may show any of them.
const SERVICES_FILE = path.join(__dirname, '..', 'services.yaml')
const PRICES_FILE = path.join(__dirname, '..', 'prices', 'aws.yaml')
const AZURE_PRICES_FILE = path.join(__dirname, '..', 'prices', 'azure.yaml')
const GCP_PRICES_FILE = path.join(__dirname, '..', 'prices', 'gcp.yaml')
// Why a default path: the server runs from the repository (content/components.json beside content/problems2); a release that keeps
// the file elsewhere passes it in (server.js passes COMPONENTS_FILE, the same variable the components list is read from)
const DEFAULT_COMPONENTS_FILE = path.join(__dirname, '..', '..', '..', '..', 'content', 'components.json')
// Why a closed list: `readJudgeText` is given a name by the judge, and only the judge's own data files may be read through it
const JUDGE_FILES = Object.freeze({
  'capacity.yaml': CAPACITY_FILE,
  'services.yaml': SERVICES_FILE,
  'tests/generic.yaml': path.join(__dirname, '..', 'tests', 'generic.yaml'),
  'prices/aws.yaml': PRICES_FILE,
  'prices/azure.yaml': AZURE_PRICES_FILE,
  'prices/gcp.yaml': GCP_PRICES_FILE,
})

// Why guard the path: the store is given "<slug>/..." strings that may one day come from a request; `..` must not leave the root.
function createNodeStore(root = DEFAULT_ROOT, options = {}) {
  const base = path.resolve(root)
  // Why per store: the judge's data files are fixed, but where the components list sits is a deployment fact
  const judgeFiles = { ...JUDGE_FILES, 'components.json': options.componentsFile || DEFAULT_COMPONENTS_FILE }
  return {
    async readText(relPath) {
      const full = path.resolve(base, relPath)
      if (full !== base && !full.startsWith(base + path.sep)) return null
      try {
        return await fs.promises.readFile(full, 'utf8')
      } catch (e) {
        if (e.code === 'ENOENT' || e.code === 'EISDIR') return null
        throw e
      }
    },
    // Why part of the contract: the judge needs its own data files (capacity, generic tests) beside the problem's, and only a store
    // may read files; the browser's store answers the same names from text bundled into the page
    async readJudgeText(name) {
      if (!Object.hasOwn(judgeFiles, name)) throw new RangeError(`the judge has no data file "${name}"`)
      return fs.promises.readFile(judgeFiles[name], 'utf8')
    },
    // Why not part of the contract: only calibration and tests list a folder; the judge itself never does
    listFiles(relDir) {
      const full = path.resolve(base, relDir)
      return fs.existsSync(full) ? fs.readdirSync(full).sort() : []
    },
  }
}

// Why synchronous and here: tests and scripts want the capacity text once at start-up; the browser bundles the file instead
function readCapacityText() {
  return fs.readFileSync(CAPACITY_FILE, 'utf8')
}

module.exports = { createNodeStore, readCapacityText, DEFAULT_ROOT }
