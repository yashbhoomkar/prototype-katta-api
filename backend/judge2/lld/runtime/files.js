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
  'katta/errors.py',
  'katta/world.py',
  'katta/parts/__init__.py',
  'katta/parts/base.py',
  'katta/parts/registry.py',
  'katta/parts/sql_lex.py',
  'katta/parts/sql_values.py',
  'katta/parts/sql_schema.py',
  'katta/parts/sql_rewrite.py',
  'katta/parts/sql_statement.py',
  'katta/parts/sql.py',
  'katta/parts/cache_eviction.py',
  'katta/parts/cache.py',
  'katta/clients/__init__.py',
  'katta/clients/sql.py',
  'katta/clients/redis.py',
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
