// model: the files half of a workspace (JUDGE.md 9.1) and its validator (plain code, no database, no Mongoose)
const { isObject, textProblem } = require('./rules')
const { ID_REGEX } = require('./Canvas')
const { MAX_FILES, MAX_FILE_BYTES, MAX_FILES_TOTAL_BYTES, MAX_NOTE_BYTES, MAX_NOTES_TOTAL_BYTES, FILE_PATH_REGEX, LLD_PATH_REGEX, LLD_CPP_PATH_REGEX } = require('./Workspace')

const TOP_KEYS = new Set(['language', 'files', 'notes'])

// Why clipped: a path or id in an error message is the reader's own text, so a very long one must not make the message itself huge
const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}...` : text)

// Checks a whole files document in one pass over its files and notes, and builds the canonical copy that is stored.
// Input: { language: "python", files: { "<path>": "<text>" }, notes: { "<node id>": "<text>" } } (notes optional).
// Returns { error } (always starting with the path of the problem, so the page can show it) or { doc, text }; the caller sends the
// text on, so nothing parses it again. Like the canvas, it checks and never grades: bad Python is allowed, only a document the page
// could not reopen, or one that breaks a limit, is refused.
// `lld: true` also accepts the new LLD judge's folder (LLD_PATH_REGEX). Why opt-in: only the routes that receive a reader's saved files may see it;
// a caller that does not ask (a solution file) keeps the old rule exactly. The count and size limits are for all files together either way.
// `language: 'cpp'` checks a C++ draft of the new judge: it has that judge's folder only.
const validateFiles = (input, { lld = false, language = 'python' } = {}) => {
  const allowed = language === 'cpp' ? (path) => LLD_CPP_PATH_REGEX.test(path) : (path) => FILE_PATH_REGEX.test(path) || (lld && LLD_PATH_REGEX.test(path))
  // clearing the files is DELETE on the workspace; accepting null here would let a buggy autosave wipe the code
  if (input === null) return { error: 'files must be an object, not null (to clear the files, use DELETE on the workspace)' }
  if (!isObject(input)) return { error: 'files must be an object' }
  for (const key of Object.keys(input)) if (!TOP_KEYS.has(key)) return { error: `files.${key} is not a known field` }
  // each draft has one language, so a mixed-up save is refused and never stored over the other one
  if (input.language !== language) return { error: `files.language must be "${language}"` }
  if (!isObject(input.files)) return { error: 'files.files must be an object of file paths to text' }
  const notes = input.notes === undefined ? {} : input.notes
  if (!isObject(notes)) return { error: 'files.notes must be an object of part ids to text' }

  const paths = Object.keys(input.files)
  if (paths.length > MAX_FILES) return { error: `files.files must have at most ${MAX_FILES} files` }
  // sorted, so the same code is always the same stored text whatever order the page sent its files in
  paths.sort()
  const files = {}
  let total = 0
  for (const path of paths) {
    const at = `files.files["${path}"]`
    if (!allowed(path)) return { error: `files.files has the path "${clip(path, 60)}", which must match ${(language === 'cpp' ? LLD_CPP_PATH_REGEX : FILE_PATH_REGEX).source}` }
    const text = input.files[path]
    if (typeof text !== 'string') return { error: `${at} must be a string` }
    // UTF-8 bytes, checked after parsing: the limits are on what is stored, not on what JSON escaping made of it
    const bytes = Buffer.byteLength(text)
    if (bytes > MAX_FILE_BYTES) return { error: `${at} must be at most ${MAX_FILE_BYTES} bytes` }
    total += bytes
    if (total > MAX_FILES_TOTAL_BYTES) return { error: `files.files must be at most ${MAX_FILES_TOTAL_BYTES} bytes in all` }
    const bad = textProblem(text)
    if (bad) return { error: `${at} line ${bad.line} ${bad.why}` }
    files[path] = text
  }

  const noteIds = Object.keys(notes).sort()
  // Why entries and fromEntries: a part id may be `__proto__`, which a plain `kept[id] = text` would turn into a prototype assignment and lose
  const kept = []
  let notesTotal = 0
  for (const id of noteIds) {
    const shown = clip(id, 40)
    const at = `files.notes["${shown}"]`
    if (!ID_REGEX.test(id)) return { error: `files.notes has the id "${shown}", which must match ${ID_REGEX.source}` }
    const text = notes[id]
    if (typeof text !== 'string') return { error: `${at} must be a string` }
    const bytes = Buffer.byteLength(text)
    if (bytes > MAX_NOTE_BYTES) return { error: `${at} must be at most ${MAX_NOTE_BYTES} bytes` }
    notesTotal += bytes
    if (notesTotal > MAX_NOTES_TOTAL_BYTES) return { error: `files.notes must be at most ${MAX_NOTES_TOTAL_BYTES} bytes in all` }
    const bad = textProblem(text)
    if (bad) return { error: `${at} line ${bad.line} ${bad.why}` }
    // an empty note is no note: the part is simply not described, and the stored text stays small
    if (text !== '') kept.push([id, text])
  }

  const doc = { language, files, notes: Object.fromEntries(kept) }
  return { doc, text: JSON.stringify(doc) }
}

module.exports = { validateFiles }
