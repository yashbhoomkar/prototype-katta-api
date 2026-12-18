// service: loads every problem's reference solution once at startup (content/solutions/<slug>.json), like the judge files
const { loadContent } = require('./contentStore')
const { validateSolution } = require('../models/Solution')

// problemStore is required because a solution for a slug that is not a problem could never be reached; lookup is the components lookup the canvas validator needs
// WHY the body is built here and never per request: a solution is the same for every reader, so a request only checks sign-in and sends a string
// `writeup` is null until the owners write the explanations; the field is already in the response so the page's slot needs no API change later
// WHY the loader allows a problem without a solution: the route then answers 404 and the page shows nothing to unlock. Shipping every problem with its solution is a separate rule,
// kept by a test (test/solutions.test.js), so the loader itself never has to refuse a start over it
const loadSolutions = (dir, problemStore, lookup) => {
  if (!problemStore || !problemStore.bySlug) throw new Error('loadSolutions needs the loaded problem store')
  if (!lookup) throw new Error('loadSolutions needs the components lookup')
  return loadContent(dir, {
    label: 'Solution',
    layout: 'flat',
    validate: validateSolution(lookup),
    check: (solutions) => solutions.filter((s) => !problemStore.bySlug.has(s.slug)).map((s) => `${s.slug}.json: there is no problem called "${s.slug}"`),
    build: (solution) => ({ meta: { slug: solution.slug }, body: { canvas: solution.canvas, files: solution.files, writeup: null } }),
    compare: (a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0),
  })
}

module.exports = { loadSolutions }
