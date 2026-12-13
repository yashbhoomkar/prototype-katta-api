// service: checks links between the article store and the problem store, which neither can check alone
const { validateLabProblems } = require('../models/Article')
const { validateProblemLinks, validateProblemLabs } = require('../models/Problem')

// throws once with every dangling link, so a bad link stops the deploy instead of reaching readers
const checkCrossRefs = (articles, problems) => {
  const errors = [
    ...validateProblemLinks(problems.list.map((e) => e.data), new Set(articles.bySlug.keys())),
    ...validateLabProblems(articles.list.map((e) => e.data), new Set(problems.bySlug.keys())),
    ...validateProblemLabs(problems.list.map((e) => e.data), new Set(problems.bySlug.keys())),
  ]
  if (errors.length) throw new Error(`Link check failed:\n${errors.map((e) => `- ${e}`).join('\n')}`)
}

module.exports = { checkCrossRefs }
