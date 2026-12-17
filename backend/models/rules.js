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

// text a reader or a content author types into a file (JUDGE.md 9.1): valid Unicode (no lone surrogate, which cannot be stored as
// UTF-8 and which a database or a parser may refuse) and no control character except tab, newline and carriage return (JSON writes
// the others as six bytes each, so refusing them keeps a body within twice its text's size)
const BAD_CHAR = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[^\P{Cc}\t\n\r]/u
// returns null when the text is fine, else { line, why } with the 1-based line of the first bad character
const textProblem = (text) => {
  const m = BAD_CHAR.exec(text)
  if (!m) return null
  let line = 1
  for (let i = text.indexOf('\n'); i !== -1 && i < m.index; i = text.indexOf('\n', i + 1)) line += 1
  const lone = m[0].length === 1 && m[0] >= '\uD800' && m[0] <= '\uDFFF'
  return { line, why: lone ? 'is not valid Unicode (a lone surrogate)' : 'has a control character (only tab, newline and carriage return are allowed)' }
}

module.exports = { textProblem, SLUG_REGEX, DATE_REGEX, isText, isObject, isDate, isSlug }
