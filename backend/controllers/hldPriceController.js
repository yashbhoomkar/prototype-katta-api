// controller: serves the HLD price table the meter above the canvas reads
const { sendCached } = require('./cache')

// the table is the same for everyone and holds nothing personal, whatever SIGNIN_REQUIRED says
const SCOPE = 'public'

// the store holds the body and ETag precomputed at startup, so a request only sends them
const createHldPriceController = (hldPrices) => {
  const getPrices = (req, res) => sendCached(req, res, hldPrices.json, hldPrices.etag, SCOPE)
  return { getPrices }
}

module.exports = { createHldPriceController }
