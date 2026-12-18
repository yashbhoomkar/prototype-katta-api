// model: one problem's reference solution file (content/solutions/<slug>.json) and its validator (plain code, no database)
// WHY this is a separate file from the judge: the judge file holds hidden tests that must never be served, while a solution is meant to be read by a signed-in reader;
// keeping them apart means nothing in the judge file can leak by accident when a solution is served
const { isObject, isSlug } = require('./rules')
const { validateCanvas } = require('./Canvas')
const { validateFiles } = require('./Files')

const TOP_KEYS = new Set(['_why', 'slug', 'canvas', 'files'])

// Returns a list of errors, each starting with the file name so one deploy shows every fix at once.
// WHY the canvas and the files go through the same validators as a save: what is served must be exactly what "Copy to Canvas" can store, so a solution that
// the workspace would refuse (a part that does not exist, a file too big) stops the start, not a reader's autosave
// WHY the stored copy must equal its canonical text: the served body is the canonical text, and the calibration tests judge the file itself, so any difference
// would mean the tests prove one design and readers get another
const validateSolution = (lookup) => (obj, file) => {
  const name = file.replace(/\.json$/, '')
  const fail = (message) => [`${file}: ${message}`]
  if (!isObject(obj)) return fail('must be a JSON object')
  for (const key of Object.keys(obj)) if (!TOP_KEYS.has(key)) return fail(`${key} is not a known field`)
  if (!isSlug(obj.slug)) return fail('slug must match ^[a-z0-9][a-z0-9-]{0,63}$')
  if (obj.slug !== name) return fail(`slug "${obj.slug}" must equal the file name "${name}"`)
  const canvas = validateCanvas(obj.canvas, lookup)
  if (canvas.error) return fail(canvas.error)
  const files = validateFiles(obj.files)
  if (files.error) return fail(files.error)
  if (JSON.stringify(JSON.parse(canvas.text)) !== JSON.stringify(obj.canvas)) return fail('canvas is not in its canonical form (save it through the canvas validator)')
  if (JSON.stringify(JSON.parse(files.text)) !== JSON.stringify(obj.files)) return fail('files is not in its canonical form (save it through the files validator)')
  return []
}

module.exports = { validateSolution }
