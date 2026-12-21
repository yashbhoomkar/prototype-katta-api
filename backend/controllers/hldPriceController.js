// controller: serves the HLD price tables the meter above the canvas reads
const { sendCached } = require('./cache')

// the table is the same for everyone and holds nothing personal, whatever SIGNIN_REQUIRED says
const SCOPE = 'public'

// the store holds each body and ETag precomputed at startup, so a request only sends them.
// GET /v1/hld/prices is the AWS table (the one the judge's base cost reads); ?cloud=azure picks another cloud's table.
// Why `clouds` may be missing: an app built with an older store object has the AWS table only
const createHldPriceController = (hldPrices) => {
  const clouds = hldPrices.clouds || { aws: hldPrices }
  const getPrices = (req, res) => {
    const cloud = req.query.cloud === undefined ? null : String(req.query.cloud)
    const entry = cloud === null ? hldPrices : Object.hasOwn(clouds, cloud) ? clouds[cloud] : null
    if (!entry) return res.status(404).json({ error: 'Price table not found' })
    sendCached(req, res, entry.json, entry.etag, SCOPE)
  }
  return { getPrices }
}

module.exports = { createHldPriceController }
