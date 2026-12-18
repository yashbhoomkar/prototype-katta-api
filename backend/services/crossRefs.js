// service: checks links between the article store and the problem store, which neither can check alone
const { validateProblemLinks, validateProblemLabs } = require('../models/Problem')

// throws once with every dangling link, so a bad link stops the deploy instead of reaching readers
const checkCrossRefs = (articles, problems) => {
  const errors = [
    ...validateProblemLinks(problems.list.map((e) => e.data), new Set(articles.bySlug.keys())),
    ...validateProblemLabs(problems.list.map((e) => e.data), new Set(problems.bySlug.keys())),
    // a mapped problem must exist, or the "Try it" card would be a dead link; null means "no equivalent here" and is allowed
    ...Object.entries(articles.problemLinks || {}).filter(([, slug]) => slug !== null && !problems.bySlug.has(slug)).map(([key, slug]) => `problem-links.json: "${key}" maps to "${slug}", which is not a problem`),
  ]
  if (errors.length) throw new Error(`Link check failed:\n${errors.map((e) => `- ${e}`).join('\n')}`)
}

module.exports = { checkCrossRefs }
