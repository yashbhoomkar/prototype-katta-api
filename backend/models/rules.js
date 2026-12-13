// model: small checks shared by every content validator, so articles and problems agree on what a slug or date is
// lowercase URL-safe slug, no leading hyphen, max 64 chars, so slugs are safe in URLs and file names
const SLUG_REGEX = /^[a-z0-9][a-z0-9-]{0,63}$/
// strict YYYY-MM-DD so dates sort and display consistently (Date.parse alone accepts many formats)
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/

// whitespace-only strings count as empty, so blank content can't pass validation
const isText = (v) => typeof v === 'string' && v.trim() !== ''
// arrays and null are typeof 'object' too, so exclude them explicitly
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)
// one place for the date rule so articles and problems can't drift apart
const isDate = (v) => typeof v === 'string' && DATE_REGEX.test(v) && !Number.isNaN(Date.parse(v))
// a valid slug is text that matches the regex
const isSlug = (v) => isText(v) && SLUG_REGEX.test(v)

module.exports = { SLUG_REGEX, DATE_REGEX, isText, isObject, isDate, isSlug }
