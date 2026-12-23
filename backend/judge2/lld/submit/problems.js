'use strict'
// Why this file exists: a problem's LLD files (with the hidden tests and the behaviour model) as the data a job carries,
// read on the server only. Why sent in the job: the runner has no settings saying where the content of this release is,
// and it then judges exactly the files the API checked.
const fs = require('fs')
const path = require('path')
const { checkProblemFiles } = require('../load/problemFiles')
const { prepareSuite } = require('../runner/suite')

const DEFAULT_ROOT = path.join(__dirname, '..', '..', '..', '..', 'content', 'problems2')
// Why the shape is checked before any file is looked for: a slug comes from a URL
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/

// load(slug) -> null (no LLD judge for it) or { data, testsVersion, problemVersion, testIds }; throws on broken files
function createLldProblems({ root = DEFAULT_ROOT } = {}) {
  // Why cached: the files do not change while the server runs, and parsing and checking them per Submit would repeat
  const cache = new Map()
  const read = (slug) => {
    const folder = path.join(root, slug)
    if (!fs.existsSync(path.join(folder, 'lld', 'lld.yaml'))) return null
    const files = checkProblemFiles(slug, { root })
    if (files.errors.length) throw new Error(`the LLD files of ${slug} are broken`)
    const modelFile = path.join(folder, 'lld', 'model.py')
    const data = {
      problem: files.problem, lld: files.lld, visible: files.visible, hidden: files.hidden,
      model: fs.existsSync(modelFile) ? fs.readFileSync(modelFile, 'utf8') : null,
    }
    const suite = prepareSuite(data)
    if (suite.errors.length) throw new Error(`the LLD files of ${slug} cannot be judged`)
    return {
      data,
      testsVersion: suite.testsVersion,
      problemVersion: suite.problemVersion ?? null,
      // Why: the API holds an Accepted to this list, so a result with a test missing is never a pass
      testIds: suite.tests.map((t) => t.id),
    }
  }
  return {
    load(slug) {
      if (!SLUG.test(slug)) return null
      if (cache.has(slug)) return cache.get(slug)
      const found = read(slug)
      // a miss is not cached, so unknown slugs cannot fill the memory
      if (found) cache.set(slug, found)
      return found
    },
  }
}

module.exports = { createLldProblems, DEFAULT_ROOT }
