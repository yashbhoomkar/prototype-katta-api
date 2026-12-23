// tests: the shared file system part and `files(name)` (L16b): read, write, append, list, stat, atomic rename,
// delete, locks, errors, faults, wiring and the starting file.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { runWorld, filesPart, getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')
const { buildDesign } = require('../judge2/lld/build/build')
const { checkWiring } = require('../judge2/lld/wiring/wiring')
const { drawingNotes } = require('../judge2/lld/notes')

before(async () => { await getPythonRuntime() })

const RUN = { module: 'app', function: 'handle' }
const run = (body, calls = [RUN], text = '') => runWorld({ code: `from katta import files\nfs = files("disk")\ndef handle():\n${body.map((l) => `    ${l}`).join('\n')}\n`, parts: [filesPart('disk', text)], calls })

// Why: the calls a design that shares uploads between servers makes
test('write, append, read, list, stat, rename and delete', async () => {
  const out = await run(['fs.makedirs("/mnt/disk/a/b", exist_ok=True)', 'with fs.open("a/b/x.tmp", "w") as f:', '    f.write("one\\n")',
    'with fs.open("/mnt/disk/a/b/x.tmp", "a") as f:', '    f.write("two\\n")', 'held = fs.open("a/b/x.tmp")', 'fs.rename("a/b/x.tmp", "a/b/x")',
    'r = [fs.listdir("a/b"), fs.stat("a/b/x").st_size, fs.exists("a/b/x.tmp"), held.read(), [l for l in fs.open("a/b/x")]]',
    'f = fs.open("a/b/x", "r+b")', 'f.seek(4)', 'f.write(b"TWO")', 'r.append(fs.open("a/b/x").read())', 'fs.remove("a/b/x")', 'fs.rmdir("a/b")', 'r.append(fs.listdir("a"))', 'return r'])
  assert.equal(out.trace.error, null, out.trace.error?.message)
  assert.deepEqual(out.trace.response, [['x'], 8, false, 'one\ntwo\n', ['one\n', 'two\n'], 'one\nTWO\n', []])
})

// Why: the errors are Python's own, a path cannot leave the mount, and a lock keeps a second holder out
test('errors and locks', async () => {
  const out = await run(['fs.open("x", "x").close()', 'fs.mkdir("d")', 'seen = []',
    'for bad in (lambda: fs.open("x", "x"), lambda: fs.open("nope"), lambda: fs.open("d"), lambda: fs.listdir("x"), lambda: fs.open("../other/x", "w"), lambda: fs.rmdir(".")):',
    '    try:', '        bad()', '    except OSError as e:', '        seen.append(type(e).__name__)',
    'a, b = fs.open("x", "a"), fs.open("x", "a")', 'fs.flock(a, fs.LOCK_EX | fs.LOCK_NB)', 'try:', '    fs.flock(b, fs.LOCK_SH | fs.LOCK_NB)', 'except BlockingIOError:', '    seen.append("held")',
    'a.close()', 'fs.flock(b, fs.LOCK_EX | fs.LOCK_NB)', 'seen.append("taken")', 'return seen'])
  assert.equal(out.trace.error, null, out.trace.error?.message)
  assert.deepEqual(out.trace.response, ['FileExistsError', 'FileNotFoundError', 'IsADirectoryError', 'NotADirectoryError', 'FileNotFoundError', 'OSError', 'held', 'taken'])
})

// Why: down and slow raise what a mounted file system raises and change nothing
test('down and slow', async () => {
  for (const [action, args, kind] of [['kill', {}, 'OSError'], ['slow', { extra_ms: 70000 }, 'TimeoutError']]) {
    const out = await run(['fs.open("x", "w")'], [{ actions: [{ part: 'disk', action, args }] }, RUN, { actions: [{ part: 'disk', action: 'snapshot' }] }])
    assert.equal(out.traces[0].error.kind, kind)
    assert.deepEqual(out.result.action_results.at(-1).result.files, {})
  }
})

// Why: the arrow is checked as for every part, and the note's example must build
test('wiring, a broken setting and the starting file', async () => {
  const runtime = await getPythonRuntime()
  const PROBLEM = { endpoints: [{ method: 'POST', path: '/o', called_by: ['c'], response: { status: 200, body: { type: 'object', fields: {} } } }], callers: [{ id: 'c', name: 'C' }] }
  const server = 'from katta import APIRouter, files\nrouter = APIRouter()\nfs = files("disk")\n\n@router.post("/o")\ndef o():\n    return {}\n'
  const build = (arrows, text) => buildDesign({ canvas: { parts: [{ id: 'client_1', kind: 'client', caller: 'c' }, { id: 'a', kind: 'server', file: 'a.py' }, { id: 'disk', kind: 'file-storage', file: 'disk.yaml' }], arrows }, files: { 'a.py': server, 'disk.yaml': text }, problem: PROBLEM, runtime, latency: loadLatencyTable(), seed: 1 })
  assert.match(checkWiring(await build([{ from: 'client_1', to: 'a' }], '')).errors[0].message, /needs an arrow from a to disk/)
  assert.deepEqual(checkWiring(await build([{ from: 'client_1', to: 'a' }, { from: 'a', to: 'disk' }], '')).errors, [])
  assert.match((await build([{ from: 'client_1', to: 'a' }], 'mount: media\n')).errors[0].message, /mount/)
  const { lines } = drawingNotes({ parts: [{ stem: 'disk', block: 'file-storage', name: 'disk' }], arrows: [], endpoints: [] }).of('disk')
  const out = await run(['return 1'], [RUN], lines.filter((l) => l.startsWith('  ')).map((l) => l.slice(2)).join('\n'))
  assert.equal(out.result.ok, true, JSON.stringify(out.result.violations))
})
