// controller: POST /v1/simulate, runs a canvas and returns where the design strains (API-DESIGN 3.3.3)
const { validateCanvas } = require('../models/Canvas')
const { simulate } = require('../services/simulator')

// lookup is the components lookup (services/componentStore.js), used for both the checks and the run
const createSimulateController = (lookup) => {
  // WHY the same validator as a save: a run must refuse exactly what a save refuses, so the simulator can trust its input
  // (known components, props in range, arrows between real nodes) and needs no defensive checks of its own
  // nothing is stored and no user is involved, so it answers 200 with the numbers, or 400 naming the path of the first problem
  const postSimulate = (req, res) => {
    const { canvas } = req.body || {}
    const checked = validateCanvas(canvas, lookup)
    if (checked.error) return res.status(400).json({ error: checked.error })
    res.json(simulate(checked.doc, lookup))
  }
  return { postSimulate }
}

module.exports = { createSimulateController }
