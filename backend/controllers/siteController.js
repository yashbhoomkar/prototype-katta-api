// controller: serves the site config the frontend loads first
const { sendCached } = require('./cache')

// the site config is public whatever SIGNIN_REQUIRED says: the frontend needs it before anyone can sign in
const SCOPE = 'public'

// the store holds the body and ETag precomputed at startup, so a request only sends them
const createSiteController = (siteStore) => {
  const getSite = (req, res) => sendCached(req, res, siteStore.json, siteStore.etag, SCOPE)
  return { getSite }
}

module.exports = { createSiteController }
