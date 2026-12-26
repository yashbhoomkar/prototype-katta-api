'use strict'
// Why its own file: the page needs it with starter.js and must not load the checks of the compile side for it.

// The text with comments, strings and character constants blanked, line for line. Why: "fork (" in a comment is no call.
function codeOnly(text) {
  const blank = (found) => found.replace(/[^\n]/g, ' ')
  return text.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|R"([^\s()\\]{0,16})\([\s\S]*?\)\1"|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])+'/g, blank)
}

module.exports = { codeOnly }
