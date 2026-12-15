// service: loads every problem file into memory once, at startup
const { loadContent } = require('./contentStore')
const { validateProblem, validateProblemNumbers } = require('../models/Problem')

// problems sit flat in one folder; the list and detail bodies are built once so requests do no work
const loadProblems = (dir) =>
  loadContent(dir, {
    label: 'Problem',
    layout: 'flat',
    validate: validateProblem,
    // numbers are unique across the set, which no single file can show, so it is checked once all files are read
    check: validateProblemNumbers,
    build: (problem) => {
      const { slug, number, title, difficulty, topics, updated } = problem
      return { meta: { slug, number, title, difficulty, topics, updated }, body: { problem } }
    },
    // the owner sets the order with `number` (unique, so no tie-break is needed); the list is the same sequence the reader sees
    compare: (a, b) => a.number - b.number,
  })

module.exports = { loadProblems }
