// model: the problem format and a plain validator (no database, no Mongoose)
const { isText, isObject, isDate, isSlug } = require('./rules')
const { validateBlocks } = require('./blocks')

// the only values the frontend can filter by
const DIFFICULTIES = ['easy', 'medium', 'hard']

// one entry per format version, so a future version is one new entry; the input and output of problems will change
// required sections come first and in this order; other sections may follow
const FORMATS = {
  1: { required: ['brief', 'requirements', 'constraints'] },
}

// collects every error instead of stopping at the first, so one deploy attempt shows all problems
// file is the path under the content dir, like "restaurant-search.json"
const validateProblem = (obj, file) => {
  const errors = []
  // prefix with the file so each error says where to look
  const fail = (msg) => errors.push(`${file}: ${msg}`)
  // nothing below works on a non-object, so stop here
  if (!isObject(obj)) return [`${file}: must be a JSON object`]

  // the slug is tied to the file name so URLs and files can never disagree
  const name = file.replace(/\.json$/, '')
  if (!isSlug(obj.slug)) fail('slug must match ^[a-z0-9][a-z0-9-]{0,63}$')
  else if (obj.slug !== name) fail(`slug "${obj.slug}" must equal the file name "${name}"`)

  // the format decides which sections are required, so an unknown one can't be checked and must stop the deploy
  const format = FORMATS[obj.format]
  if (!format) fail(`format must be one of ${Object.keys(FORMATS).join(', ')}`)

  // the display number ("Problem 01") orders the list, so it must be a usable position; uniqueness needs every file, so validateProblemNumbers checks it
  if (!Number.isInteger(obj.number) || obj.number < 1) fail('number must be a positive integer')

  if (!isText(obj.title)) fail('title must be a non-empty string')
  if (!DIFFICULTIES.includes(obj.difficulty)) fail(`difficulty must be one of ${DIFFICULTIES.join(', ')}`)
  // topics drive the list filter, so at least one and each URL-safe
  if (!Array.isArray(obj.topics) || obj.topics.length === 0 || !obj.topics.every(isSlug)) {
    fail('topics must be a non-empty array of lowercase slugs')
  }
  if (!isDate(obj.updated)) fail('updated must be a YYYY-MM-DD date')

  // shape is checked here, existence of articles in validateProblemLinks once the articles have loaded and of problems in validateProblemRelated
  if (!isObject(obj.related) || !Array.isArray(obj.related.articles) || !obj.related.articles.every(isSlug)) {
    fail('related must be { articles: [slugs], problems: [slugs] (optional) }')
  } else if (obj.related.problems !== undefined) {
    // "Similar questions" is optional, so a file without it stays valid; when present it must be a clean list: a repeat would show a
    // link twice, and a problem listed as similar to itself would be a pointless link
    const { problems } = obj.related
    if (!Array.isArray(problems) || !problems.every(isSlug)) fail('related.problems must be an array of lowercase slugs')
    else {
      if (new Set(problems).size !== problems.length) fail('related.problems must not repeat a slug')
      if (problems.includes(obj.slug)) fail('related.problems must not list the problem itself')
    }
  }

  // `_why` is the author's note on why the figures are what they are (JSON has no comments); the problem store drops it before serving, so only its shape is checked here
  if (obj._why !== undefined && !(isText(obj._why) || (Array.isArray(obj._why) && obj._why.length > 0 && obj._why.every(isText)))) fail('_why must be a non-empty string or an array of them')

  // a problem with no sections has nothing to show
  if (!Array.isArray(obj.sections) || obj.sections.length === 0) {
    fail('sections must be a non-empty array')
    return errors
  }
  const ids = new Set()
  obj.sections.forEach((s, i) => {
    if (!isObject(s) || !isSlug(s.id) || !isText(s.title)) {
      return fail(`sections[${i}] needs a lowercase id and a title`)
    }
    // ids are anchors on the page, so a repeat would link to the wrong section
    if (ids.has(s.id)) fail(`sections[${i}] duplicate section id "${s.id}"`)
    ids.add(s.id)
    // an empty section would render a heading with nothing under it
    if (!Array.isArray(s.blocks) || s.blocks.length === 0) fail(`sections[${i}].blocks must be a non-empty array`)
    else validateBlocks(s.blocks, `sections[${i}].blocks`).forEach(fail)
  })

  // required sections must lead in order so every problem page reads the same way
  if (format) {
    const lead = obj.sections.slice(0, format.required.length).map((s) => s && s.id)
    if (lead.join() !== format.required.join()) fail(`sections must start with ${format.required.join(', ')} in that order`)
  }

  return errors
}

// two problems with one number would make the list order ambiguous and show two "Problem 03"s; runs over the problems that passed validateProblem
const validateProblemNumbers = (problems) => {
  const errors = []
  const owner = new Map()
  for (const p of problems) {
    if (owner.has(p.number)) errors.push(`${p.slug}.json: duplicate number ${p.number} (also used by ${owner.get(p.number)}.json)`)
    else owner.set(p.number, p.slug)
  }
  return errors
}

// a similar-problem link to a missing problem would be a dead link; the set is known as soon as the problems are read, so this is
// part of the problem load (not the cross-store check) and the error names the file; runs over the problems that passed validateProblem
const validateProblemRelated = (problems) => {
  const slugs = new Set(problems.map((p) => p.slug))
  const errors = []
  for (const p of problems) {
    for (const slug of p.related.problems || []) {
      if (!slugs.has(slug)) errors.push(`${p.slug}.json: related.problems slug "${slug}" does not exist`)
    }
  }
  return errors
}

// a lab block in a problem opens another problem in the canvas; a dangling slug would be a dead button
const validateProblemLabs = (problems, problemSlugs) => {
  const errors = []
  for (const p of problems) {
    p.sections.forEach((s, i) => s.blocks.forEach((b, j) => {
      if (b.t === 'lab' && !problemSlugs.has(b.problem)) {
        errors.push(`${p.slug}.json: sections[${i}].blocks[${j}] lab problem "${b.problem}" does not exist`)
      }
    }))
  }
  return errors
}

// needs both stores, so it runs after articles and problems have loaded; a dangling link would be a dead end for readers
const validateProblemLinks = (problems, articleSlugs) => {
  const errors = []
  for (const p of problems) {
    for (const slug of p.related.articles) {
      if (!articleSlugs.has(slug)) errors.push(`${p.slug}.json: related.articles slug "${slug}" does not exist`)
    }
  }
  return errors
}

module.exports = { DIFFICULTIES, FORMATS, validateProblem, validateProblemNumbers, validateProblemRelated, validateProblemLinks, validateProblemLabs }
