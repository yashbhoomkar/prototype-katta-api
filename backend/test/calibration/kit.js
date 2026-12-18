// Helpers shared by the calibration designs and the calibration test (JUDGE.md 8.4)
// Why this file exists: both problems calibrate the same way (a reference, a starting design, wrong designs, the caps), so the way a design is run,
// raised to its caps or reduced to its templates is written once and cannot differ between the two problems.
const { getHost } = require('../judgeKit')
const { judgeDesign } = require('../../judge/core/judge')
const path = require('path')
const { loadArticles } = require('../../services/articleStore')
const { loadProblems } = require('../../services/problemStore')
const { loadComponents } = require('../../services/componentStore')
const { loadSolutions } = require('../../services/solutionStore')

// The reference designs are the served solution files (content/solutions), loaded once the way the server loads them (a bad file stops here, naming the field).
// Why through the real loader: the file the tests judge is then exactly the file readers are served, validated by the same code.
const contentRoot = path.join(__dirname, '..', '..', '..', 'content')
let solutions
const loadSolution = (slug) => {
  if (!solutions) {
    const problemStore = loadProblems(path.join(contentRoot, 'problems'), loadArticles(path.join(contentRoot, 'articles')))
    const lookup = loadComponents(path.join(contentRoot, 'components.json')).lookup
    solutions = loadSolutions(path.join(contentRoot, 'solutions'), problemStore, lookup)
  }
  const entry = solutions.bySlug.get(slug)
  if (!entry) throw new Error(`calibration bug: content/solutions/${slug}.json does not exist`)
  // a copy, so no test can change the file's data for another
  return structuredClone(entry.data)
}

// Runs one design through the judge exactly as Submit does (the full judge file, hidden tests and scale tests included)
const runDesign = async ({ judge, canvas, files, lookup, mode = 'submit' }) => judgeDesign(await getHost(), { judge, canvas, files, mode, lookup })

// The same design with every setting that has a cap raised to it (JUDGE.md 8.4: "a wrong design that fails on scale still fails with every setting at its cap").
// Why it goes by the component's own settings: a cap only means something for a block that has the setting, and a server also needs autoscale off so its
// instances really are the cap and not what autoscale picked.
const raiseToCaps = (canvas, caps, lookup) => {
  const out = structuredClone(canvas)
  for (const n of out.nodes) {
    const spec = lookup.get(n.component)
    if (!spec || !spec.propsByKey) continue
    for (const key of ['instances', 'maxInstances', 'replicas', 'shards', 'nodes', 'partitions']) {
      if (spec.propsByKey.has(key)) n.props = { ...(n.props || {}), [key]: caps[key] }
    }
  }
  return out
}

// The starting design: what the reader sees before writing anything, the reference canvas with every file as its template (JUDGE.md 2, 3)
// kindOf(name) says which template a file starts as (its part decides, JUDGE.md 3), so a file the reader has not written is exactly what the editor first shows
const templateFiles = (judge, files, kindOf) => {
  const out = { language: 'python', files: {}, notes: {} }
  for (const name of Object.keys(files.files)) out.files[name] = judge.templates[kindOf(name)]
  return out
}

module.exports = { runDesign, raiseToCaps, templateFiles, loadSolution }
