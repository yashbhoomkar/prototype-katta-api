// The single list of runtime files (paths relative to this folder). Two consumers read it: the Node environment
// writes these files into Pyodide's file system, and a later build step bundles the same list for the browser.
// One list (not a directory scan at run time) so the browser bundle can never contain a file the server
// does not, which would break "same files, identical traces"; a test checks the list against the disk.
const path = require('path')

const RUNTIME_DIR = __dirname

const RUNTIME_FILES = [
  'katta/__init__.py',
  'katta/clock.py',
  'katta/rand.py',
  'katta/trace.py',
  'katta/world.py',
  'katta/entry.py',
  'katta/sandbox/__init__.py',
  'katta/sandbox/limits.py',
  'katta/sandbox/errors.py',
  'katta/sandbox/rules.py',
  'katta/sandbox/astcheck.py',
  'katta/sandbox/counted.py',
  'katta/sandbox/owned.py',
  'katta/sandbox/rewrite.py',
  'katta/sandbox/guard.py',
  'katta/sandbox/imports.py',
  'katta/sandbox/restricted_builtins.py',
  'katta/sandbox/core.py',
]

module.exports = { RUNTIME_DIR, RUNTIME_FILES, runtimeFilePath: (rel) => path.join(RUNTIME_DIR, rel) }
