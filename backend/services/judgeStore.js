// service: loads every problem's judge file into memory once, at startup (JUDGE.md 8)
const { loadContent } = require('./contentStore')
const { validateJudge, publicJudge } = require('../models/Judge')

// judge files sit flat in one folder, one per problem, named after the problem's slug, like the problem files
// problemStore is required because a judge for a slug that is not a problem could never be reached; a missing one is a wiring mistake and must stop startup
// each entry keeps the whole validated file in `data` (Submit judges against it, hidden tests included, on the server only) and the public part
// as a body and ETag built here, so GET /problems/:slug/judge does no work per request
const loadJudges = (dir, problemStore) => {
  if (!problemStore || !problemStore.bySlug) throw new Error('loadJudges needs the loaded problem store')
  return loadContent(dir, {
    label: 'Judge',
    layout: 'flat',
    validate: validateJudge,
    // which problems exist is only known once both stores have loaded, so it is checked here, naming the file, like the other cross-checks
    check: (judges) => judges.filter((j) => !problemStore.bySlug.has(j.slug)).map((j) => `${j.slug}.json: there is no problem called "${j.slug}"`),
    build: (judge) => ({ meta: { slug: judge.slug }, body: { judge: publicJudge(judge) } }),
    compare: (a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0),
  })
}

module.exports = { loadJudges }
