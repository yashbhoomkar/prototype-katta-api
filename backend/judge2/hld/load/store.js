'use strict'
// Why this file exists: 22 section 8 says file access goes through a ProblemStore that is passed in, so the same loading code
// runs in the browser (which gets the public files) and on the server (which gets all of them), and tests can hand it
// a few strings. This module is that contract and the functions that use it. It reads no file and no clock itself.
//
// ProblemStore: { readText(path): Promise<string | null> }. `path` is relative to the problems folder ("url-shortener/problem.yaml");
// null means "no such file", which is not an error for the store (the loader decides whether the file was required).
const YAML = require('yaml')
const { HldLoadError } = require('./errors')
const { buildProblemSpec } = require('./problemSpec')
const { buildDesignGraph } = require('./designGraph')

// Why a wrapper: a YAML syntax error should name the file, and a duplicate key (a typo that silently drops the first value)
// must fail; `uniqueKeys` is how check-problem.js reads the same files.
function parseYaml(text, file) {
  const doc = YAML.parseDocument(text, { uniqueKeys: true })
  if (doc.errors.length > 0) {
    throw new HldLoadError('invalid_yaml', doc.errors.map((e) => ({ where: file, message: e.message.split('\n')[0] })))
  }
  return doc.toJS()
}

// Why required: problem.yaml and hld.yaml are both needed to judge anything, so a missing one is an error naming the path
function parseRequired(text, path) {
  if (text === null || text === undefined) throw new HldLoadError('missing_file', [{ where: path, message: 'the store has no such file' }])
  return parseYaml(text, path)
}

// Why: the one call the runner makes for a problem: both files in, ProblemSpec out. The two reads run together because they
// are independent (one round trip each in the browser); the files are then checked in a fixed order, so which error comes
// first never depends on which read finished first.
async function loadProblemSpec(store, slug) {
  const problemPath = `${slug}/problem.yaml`
  const hldPath = `${slug}/hld/hld.yaml`
  const [problemText, hldText] = await Promise.all([store.readText(problemPath), store.readText(hldPath)])
  return buildProblemSpec(parseRequired(problemText, problemPath), parseRequired(hldText, hldPath))
}

// Why a path argument: a drawing may be a calibration file ("<slug>/hld/designs/correct/x.yaml") or a stored submission; both
// are the same format. `capacity` and `options` go straight to buildDesignGraph.
async function loadDesignGraph(store, path, capacity, options) {
  return buildDesignGraph(parseRequired(await store.readText(path), path), capacity, options)
}

module.exports = { parseYaml, loadProblemSpec, loadDesignGraph }
