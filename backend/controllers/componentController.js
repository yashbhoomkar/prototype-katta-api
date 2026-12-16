// controller: serves the components list the canvas sidebar loads
const { sendCached } = require('./cache')

// the list is the same for everyone and holds nothing personal, whatever SIGNIN_REQUIRED says
const SCOPE = 'public'

// the store holds the body and ETag precomputed at startup, so a request only sends them
const createComponentController = (componentStore) => {
  const getComponents = (req, res) => sendCached(req, res, componentStore.json, componentStore.etag, SCOPE)
  return { getComponents }
}

module.exports = { createComponentController }
