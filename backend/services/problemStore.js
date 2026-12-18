// service: loads every problem file into memory once, at startup
const { loadContent } = require('./contentStore')
const { validateProblem, validateProblemNumbers, validateProblemRelated } = require('../models/Problem')

// the neighbour and similar-problem cards carry only what a link needs to show (LeetCode's top bar and "Similar questions"), so they stay small
const problemCard = ({ slug, number, title, difficulty }) => ({ slug, number, title, difficulty })

// problems sit flat in one folder; the list and detail bodies are built once so requests do no work
// articleStore is required because the detail body carries the titles of the articles it links to; a missing one is a wiring mistake
// and must stop startup, not leave every problem page without links
const loadProblems = (dir, articleStore) => {
  if (!articleStore || !articleStore.bySlug) throw new Error('loadProblems needs the loaded article store')
  return loadContent(dir, {
    label: 'Problem',
    layout: 'flat',
    validate: validateProblem,
    // numbers are unique across the set and similar-problem slugs must exist in it, which no single file can show, so both are checked once all files are read
    check: (problems) => [...validateProblemNumbers(problems), ...validateProblemRelated(problems)],
    build: (full, { index, items, bySlug }) => {
      // the author's `_why` note is for whoever edits the file, so it is left out of what readers are served
      const { _why, ...problem } = full
      const { slug, number, title, difficulty, topics, updated, related } = problem
      // prev/next follow the sorted order the list uses, with null at either end so the top bar can grey its arrow
      const nav = { prev: index > 0 ? problemCard(items[index - 1]) : null, next: index < items.length - 1 ? problemCard(items[index + 1]) : null }
      const links = {
        // a missing article is skipped, not thrown on: checkCrossRefs reports it with the other dangling links ("Link check failed"), so it is listed once and with them
        articles: related.articles.flatMap((s) => {
          const a = articleStore.bySlug.get(s)
          return a ? [{ slug: a.slug, section: a.section, title: a.title }] : []
        }),
        // related.problems was checked in the problem load, so every slug is in bySlug
        problems: (related.problems || []).map((s) => problemCard(bySlug.get(s))),
      }
      return { meta: { slug, number, title, difficulty, topics, updated }, body: { problem, nav, links } }
    },
    // the owner sets the order with `number` (unique, so no tie-break is needed); the list is the same sequence the reader sees
    compare: (a, b) => a.number - b.number,
  })
}

module.exports = { loadProblems }
