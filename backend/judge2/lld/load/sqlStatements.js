// Splits a .sql or .cql schema file into statements with line numbers.
// It only splits and keeps text: whether a statement is inside the supported subset is L4's job, and it needs the
// line numbers to say "line 14 of schema.sql".

// Splits on `;` that sit outside strings, quoted names, comments and $$ blocks. A character scanner (not a regex
// split) is needed because a `;` inside 'a;b' or inside a function body must not end a statement.
// Returns { statements: [{ text, line, endLine }], errors: [{ line, column, message }] }.
function splitStatements(source) {
  const statements = []
  const errors = []
  let line = 1
  let column = 1
  let i = 0
  let current = ''
  let startLine = null // line of the first real (non-comment, non-blank) character of the current statement
  let endLine = null

  // Advance one character, keeping the position for error messages.
  const step = () => {
    const ch = source[i++]
    if (ch === '\n') { line++; column = 1 } else { column++ }
    return ch
  }
  // Add a character to the current statement; the first and last non-blank characters give its line range.
  const take = (ch) => {
    current += ch
    if (startLine === null && !/\s/.test(ch)) startLine = line
    if (!/\s/.test(ch)) endLine = line
  }
  const flush = () => {
    const text = current.trim()
    if (text && startLine !== null) statements.push({ text, line: startLine, endLine })
    current = ''
    startLine = null
    endLine = null
  }

  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]
    if (ch === '-' && next === '-') { // line comment: dropped, up to (not including) the newline
      while (i < source.length && source[i] !== '\n') step()
    } else if (ch === '/' && next === '*') { // block comment: dropped; PostgreSQL nests them, so count depth
      const openLine = line
      const openColumn = column
      let depth = 0
      do {
        if (source[i] === '/' && source[i + 1] === '*') { depth++; step(); step() }
        else if (source[i] === '*' && source[i + 1] === '/') { depth--; step(); step() }
        else step()
      } while (depth > 0 && i < source.length)
      if (depth > 0) errors.push({ line: openLine, column: openColumn, message: 'unterminated /* comment' })
    } else if (ch === "'" || ch === '"') { // quoted string or name; a doubled quote inside is an escaped quote
      const openLine = line
      const openColumn = column
      let closed = false
      take(step())
      while (i < source.length) {
        const c = step()
        take(c)
        if (c === ch) {
          if (source[i] === ch) take(step()) // doubled quote: still inside
          else { closed = true; break }
        }
      }
      if (!closed) errors.push({ line: openLine, column: openColumn, message: `unterminated ${ch === "'" ? 'string' : 'quoted name'}` })
    } else if (ch === '$' && /^\$[A-Za-z_]*\$/.test(source.slice(i, i + 40))) { // $$...$$ or $tag$...$tag$ body
      const tag = source.slice(i).match(/^\$[A-Za-z_]*\$/)[0]
      const openLine = line
      const openColumn = column
      for (let k = 0; k < tag.length; k++) take(step())
      const end = source.indexOf(tag, i)
      if (end === -1) {
        errors.push({ line: openLine, column: openColumn, message: `unterminated ${tag} block` })
        while (i < source.length) take(step())
      } else {
        while (i < end + tag.length) take(step())
      }
    } else if (ch === ';') {
      step()
      flush()
    } else {
      take(step())
    }
  }
  flush() // a last statement without a closing `;`
  return { statements, errors }
}

module.exports = { splitStatements }
