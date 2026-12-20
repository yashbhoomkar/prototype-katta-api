'use strict'
// Why this file exists, and why it is separate: the HLD judge's modules must run in the browser, where there is no `fs`. The
// one Node implementation of the ProblemStore (and the capacity file read) lives here, in a file only tests and scripts
// require, so no judge module imports `fs` and a bundler never pulls it into the browser build.
const fs = require('fs')
const path = require('path')

// the problems folder at the repository root, four levels above backend/judge2/hld/load (load, hld, judge2, backend)
const DEFAULT_ROOT = path.join(__dirname, '..', '..', '..', '..', 'content', 'problems2')
const CAPACITY_FILE = path.join(__dirname, '..', 'capacity.yaml')

// Why guard the path: the store is given "<slug>/..." strings that may one day come from a request; `..` must not leave the root.
function createNodeStore(root = DEFAULT_ROOT) {
  const base = path.resolve(root)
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
