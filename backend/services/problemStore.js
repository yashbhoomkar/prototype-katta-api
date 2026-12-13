// service: loads every problem file into memory once, at startup
const { loadContent } = require('./contentStore')
const { validateProblem, DIFFICULTIES } = require('../models/Problem')

// problems sit flat in one folder; the list and detail bodies are built once so requests do no work
const loadProblems = (dir) =>
  loadContent(dir, {
    label: 'Problem',
    layout: 'flat',
    validate: validateProblem,
    build: (problem) => {
      const { slug, title, difficulty, topics, updated } = problem
      return { meta: { slug, title, difficulty, topics, updated }, body: { problem } }
    },
    // easy to hard is the learning order; slug breaks ties so the order is stable
    compare: (a, b) => DIFFICULTIES.indexOf(a.difficulty) - DIFFICULTIES.indexOf(b.difficulty) || a.slug.localeCompare(b.slug),
  })

module.exports = { loadProblems }
