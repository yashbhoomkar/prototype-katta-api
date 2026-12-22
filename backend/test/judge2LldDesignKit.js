// The drawing each URL shortener calibration design (content/problems2/url-shortener/lld/designs/) is built on, shared
// by the test files that judge them. Why one place: a witness that needs a new part adds it here once.
const fs = require('fs')
const path = require('path')
const YAML = require('yaml')

const DESIGNS = path.join(__dirname, '../../content/problems2/url-shortener/lld/designs')
// Why the default: round robin over the two copies with ALB's usual health checks; a design may bring its own lb.yaml
const LB_YAML = 'load_balancer:\n  rules:\n    - forward_to: link_server\n  target_groups:\n    link_server: {}\n'
// Why by file: a design draws the parts it has a file for, each with the arrows its code needs
const OPTIONAL = [
  { file: 'links_db.sql', part: { id: 'links_db', kind: 'sql-database' }, from: ['link_server', 'link_writer'] },
  { file: 'link_cache.yaml', part: { id: 'link_cache', kind: 'cache' }, from: ['link_server', 'link_writer'] },
  { file: 'link_jobs.yaml', part: { id: 'link_jobs', kind: 'queue' }, from: ['link_server'] },
  { file: 'link_writer.py', part: { id: 'link_writer', kind: 'worker', settings: { source: 'link_jobs' } }, from: ['link_jobs'] },
  { file: 'url_checker.yaml', part: { id: 'url_checker', kind: 'external-service' }, from: ['link_server'] },
]
// Why apart from the reader's files: sizes and zones are set on the canvas, and the re-test (L-G15) judges them; a
// design without this file gets the smallest drawing
const DRAWING = 'drawing.yaml'

// { canvas, files } of one design folder, `edit` changing its files. Why both callers into one load balancer: the
// smallest drawing every design of this problem fits on; drawing.yaml sizes it.
function design(name, edit = (f) => f) {
  const dir = path.join(DESIGNS, name)
  const files = { 'lb.yaml': LB_YAML }
  for (const f of fs.readdirSync(dir)) if (f !== 'README' && f !== DRAWING) files[f] = fs.readFileSync(path.join(dir, f), 'utf8')
  const parts = [
    { id: 'phone', kind: 'client', caller: 'customer' }, { id: 'marketing', kind: 'client', caller: 'marketing' },
    { id: 'lb', kind: 'load-balancer' }, { id: 'link_server', kind: 'server', sizes: { copies: 2 } },
    ...OPTIONAL.filter((o) => files[o.file]).map((o) => o.part),
  ]
  const drawing = fs.existsSync(path.join(dir, DRAWING)) ? YAML.parse(fs.readFileSync(path.join(dir, DRAWING), 'utf8')) : {}
  for (const [i, part] of parts.entries()) {
    const { zone, ...sizes } = drawing[part.id] || {}
    // Why a copy: OPTIONAL is shared by every design this process builds
    if (drawing[part.id]) parts[i] = { ...part, sizes: { ...part.sizes, ...sizes }, ...(zone ? { zone } : {}) }
  }
  const ids = new Set(parts.map((p) => p.id))
  const arrows = [{ from: 'phone', to: 'lb' }, { from: 'marketing', to: 'lb' }, { from: 'lb', to: 'link_server' },
    ...OPTIONAL.filter((o) => files[o.file]).flatMap((o) => o.from.filter((id) => ids.has(id)).map((from) => ({ from, to: o.part.id })))]
  return { canvas: { parts, arrows }, files: edit(files) }
}
// Why sorted: the same order on every machine
const listed = (group) => fs.readdirSync(path.join(DESIGNS, group)).sort()

module.exports = { design, listed, DESIGNS, LB_YAML }
