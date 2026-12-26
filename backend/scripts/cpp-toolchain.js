'use strict'
// Why this file exists: `npm run cpp:install [-- <archive already downloaded>]` puts the pinned C++ compiler on this
// machine (judge2/lld/cpp/toolchain.js) and prepares our library with it. CI and the server run the same command.
const { install } = require('../judge2/lld/cpp/toolchain')

// Why --download-only: CI's cache is filled by a job without npm packages, which the library's own files need
const args = process.argv.slice(2)
const downloadOnly = args.includes('--download-only')

install({ archive: args.find((a) => !a.startsWith('--')) || null, log: console.log })
  .then((dir) => {
    if (!downloadOnly) require('../judge2/lld/cpp/compile').prepare()
    console.log(`the C++ compiler is in ${dir}`)
  })
  .catch((err) => { console.error(err.message); process.exitCode = 1 })
