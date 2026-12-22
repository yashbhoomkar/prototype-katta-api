// The URL shortener's calibration designs on their drawing, shared by the test files that judge them. The drawing is in
// content/problems2/url-shortener/lld/calibration.yaml and loaded by the same code as the calibrate command, so a test
// and a calibration never judge different canvases. A witness that needs a new part adds it in that file.
const path = require('path')
const { loadDesigns } = require('../judge2/lld/calibrate/designs')

const URL_SHORTENER = loadDesigns('url-shortener', { root: path.join(__dirname, '../../content/problems2') })
const { design, listed, dir: DESIGNS } = URL_SHORTENER
const LB_YAML = URL_SHORTENER.defaultFiles['lb.yaml']

module.exports = { design, listed, DESIGNS, LB_YAML }
