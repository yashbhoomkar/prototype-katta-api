// Why this file exists: Node's way of making a runtime ready for compiled programs (C++): their Python files and
// foreign/host.js come from disk. Apart from pyodideNode.js, which the browser's bundle holds for every reader.
const fs = require('fs')
const { FOREIGN_FILES, runtimeFilePath } = require('../runtime/files')
const { ForeignHost } = require('../foreign/host')

function enableForeign(runtime) {
  runtime.enableForeign({
    sources: Object.fromEntries(FOREIGN_FILES.map((rel) => [rel, fs.readFileSync(runtimeFilePath(rel), 'utf8')])),
    host: new ForeignHost(),
  })
}

module.exports = { enableForeign }
