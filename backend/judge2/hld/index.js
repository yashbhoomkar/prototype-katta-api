'use strict'
// Why this file exists: one place that says what the HLD judge offers, so the Run screen, the Submit route and the calibrate command
// import from `judge2/hld` and not from its internal files (the same habit as load/index.js and engine/index.js).
const { judgeHld, prepareProblem, judgeDesign } = require('./judge')
const { VERDICTS, STAGES } = require('./verdict')
const { busyBand } = require('./verdict/bands')

module.exports = { judgeHld, prepareProblem, judgeDesign, VERDICTS, STAGES, busyBand }
