'use strict'
// Why this file exists: a problem's calibration designs are folders of the reader's files; the drawing they sit on, and
// what each must get, are in the problem's lld/calibration.yaml (server only). One loader, used by the calibrate command
// and the tests, so both judge the very same canvas.
const fs = require('fs')
const path = require('path')
const YAML = require('yaml')

// Why not reader files: the README says why the design is right or wrong, drawing.yaml holds its sizes and zones
const DRAWING = 'drawing.yaml'
const NOT_UPLOADED = new Set(['README', DRAWING])

const readYaml = (file) => YAML.parse(fs.readFileSync(file, 'utf8'))

// -> { design(name, edit), listed(group), names, sized(name), expected, defaultFiles }
function loadDesigns(slug, { root }) {
  const lld = path.join(root, slug, 'lld')
  const spec = readYaml(path.join(lld, 'calibration.yaml'))
  const { drawing } = spec
  const dir = path.join(lld, 'designs')
  // Why sorted: the same order on every machine
  const listed = (group) => fs.readdirSync(path.join(dir, group)).sort()
  const sized = (name) => fs.existsSync(path.join(dir, name, DRAWING))

  // { canvas, files } of one design folder ("correct/<name>"), `edit` changing its files
  function design(name, edit = (f) => f) {
    const folder = path.join(dir, name)
    const files = { ...drawing.files }
    for (const f of fs.readdirSync(folder)) if (!NOT_UPLOADED.has(f)) files[f] = fs.readFileSync(path.join(folder, f), 'utf8')
    // Why by file: a design draws the parts it has a file for, each with the arrows its code needs
    const optional = drawing.optional.filter((o) => files[o.file])
    const parts = structuredClone([...drawing.parts, ...optional.map((o) => o.part)])
    // Why sizes apart from the reader's files: they are set on the canvas, and the re-test (L-G15) judges them; a design
    // without drawing.yaml gets the smallest drawing
    const sizes = sized(name) ? readYaml(path.join(folder, DRAWING)) : {}
    for (const [i, part] of parts.entries()) {
      if (!sizes[part.id]) continue
      // Why `component` apart too: it names the cloud service a part is ("azure.table-storage"), which the cloud libraries
      // check; it is not a size
      const { zone, component, ...given } = sizes[part.id]
      parts[i] = { ...part, sizes: { ...part.sizes, ...given }, ...(zone ? { zone } : {}), ...(component ? { component } : {}) }
    }
    const ids = new Set(parts.map((p) => p.id))
    const arrows = [...drawing.arrows.map(([from, to]) => ({ from, to })),
      ...optional.flatMap((o) => o.from.filter((id) => ids.has(id)).map((from) => ({ from, to: o.part.id })))]
    return { canvas: { parts, arrows }, files: edit(files) }
  }

  const names = ['correct', 'wrong'].flatMap((group) => listed(group).map((n) => `${group}/${n}`))
  return { design, listed, names, sized, dir, expected: spec.expected || {}, defaultFiles: drawing.files }
}

module.exports = { loadDesigns }
