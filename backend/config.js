// config: values that are code, not environment, because changing them is a reviewed decision

// the Terms and Privacy Policy version a user must accept to sign in; bump it when the text changes so everyone re-accepts
// the client sends back the version it showed, so we record what the person actually saw
const TERMS_VERSION = '2026-12-13'

module.exports = { TERMS_VERSION }
