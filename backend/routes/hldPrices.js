// routes: decide which URL goes to which controller
const express = require('express')
const { createHldPriceController } = require('../controllers/hldPriceController')

// no guards: the meter loads before anyone signs in, and the table is public like the pricing pages it was read from
const createHldPriceRoutes = (hldPrices) => {
  const { getPrices } = createHldPriceController(hldPrices)
  const router = express.Router()
  router.get('/', getPrices)
  return router
}

module.exports = createHldPriceRoutes
