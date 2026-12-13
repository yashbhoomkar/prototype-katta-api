// model: the site config format and a plain validator (no database, no Mongoose)
const { isText, isObject, isDate } = require('./rules')

// nav hrefs are site paths or https links; "//host" is protocol-relative and "javascript:" would run code, so both are rejected
const isPath = (v) => isText(v) && /^(\/(?!\/)|https:\/\/)/.test(v)

// collects every error instead of stopping at the first, so one deploy attempt shows all problems
// file is the config file name, used to say where to look
const validateSite = (obj, file) => {
  const errors = []
  const fail = (msg) => errors.push(`${file}: ${msg}`)
  // nothing below works on a non-object, so stop here
  if (!isObject(obj)) return [`${file}: must be a JSON object`]

  if (!isText(obj.name)) fail('name must be a non-empty string')
  if (!isText(obj.tagline)) fail('tagline must be a non-empty string')
  // an empty nav would leave the frontend with no way to reach the content
  if (!Array.isArray(obj.nav) || obj.nav.length === 0) fail('nav must be a non-empty array')
  else {
    obj.nav.forEach((item, i) => {
      if (!isObject(item) || !isText(item.label) || !isPath(item.href)) fail(`nav[${i}] needs a label and a / path or https:// href`)
    })
  }
  // the disclaimer is shown beside every example, so both fields are required
  if (!isObject(obj.example) || !isText(obj.example.name) || !isText(obj.example.disclaimer)) {
    fail('example needs a name and a disclaimer')
  }
  if (!isDate(obj.updated)) fail('updated must be a YYYY-MM-DD date')
  return errors
}

module.exports = { validateSite }
