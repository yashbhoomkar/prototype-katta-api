// The checks every managed part owes a design (L16b): down and slow, the arrow, a bad setting by name, and a starting
// file that builds. Why shared: the same four for each kind, so one place says what "wired" means.
const { test } = require('node:test')
const assert = require('node:assert')
const { runWorld, yamlPart, getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')
const { buildDesign } = require('../judge2/lld/build/build')
const { checkWiring } = require('../judge2/lld/wiring/wiring')
const { drawingNotes } = require('../judge2/lld/notes')

const RUN = { module: 'app', function: 'handle' }

// call: one line that reaches the part `p`; bad: a setting the part refuses; ext: the part file's type
function managedChecks({ kind, factory, call, bad, badWord, ext = 'yaml', part = (text) => yamlPart(kind, 'p', text), good = '' }) {
  const lines = call.replace(/\b\w+\./, 'p.')
  test(`${kind}: down and slow raise the client's errors`, async () => {
    for (const [action, args, error] of [['kill', {}, 'EndpointConnectionError'], ['slow', { extra_ms: 100000 }, 'ReadTimeoutError']]) {
      const out = await runWorld({ code: `from katta import ${factory}\np = ${factory}("p")\ndef handle():\n    ${lines}\n`, parts: [part(good)], calls: [{ actions: [{ part: 'p', action, args }] }, RUN] })
      assert.equal(out.traces[0].error.kind, error, out.traces[0].error.message)
    }
  })

  test(`${kind}: needs an arrow, refuses a bad setting, and its starting file builds`, async () => {
    const runtime = await getPythonRuntime()
    const problem = { endpoints: [{ method: 'POST', path: '/o', called_by: ['c'], response: { status: 200, body: { type: 'object', fields: {} } } }], callers: [{ id: 'c', name: 'C' }] }
    const server = `from katta import APIRouter, ${factory}\nrouter = APIRouter()\np = ${factory}("p")\n\n@router.post("/o")\ndef o():\n    return {}\n`
    const build = (arrows, text) => buildDesign({ canvas: { parts: [{ id: 'client_1', kind: 'client', caller: 'c' }, { id: 'a', kind: 'server', file: 'a.py' }, { id: 'p', kind, file: `p.${ext}` }], arrows }, files: { 'a.py': server, [`p.${ext}`]: text }, problem, runtime, latency: loadLatencyTable(), seed: 1 })
    assert.match(checkWiring(await build([{ from: 'client_1', to: 'a' }], good)).errors[0].message, /needs an arrow from a to p/)
    assert.deepEqual(checkWiring(await build([{ from: 'client_1', to: 'a' }, { from: 'a', to: 'p' }], good)).errors, [])
    assert.match((await build([{ from: 'client_1', to: 'a' }], bad)).errors[0].message, badWord)
    const note = drawingNotes({ parts: [{ stem: 'p', block: kind, name: 'p' }], arrows: [], endpoints: [] }).of('p').lines
    const text = note.filter((l) => l.startsWith('  ')).map((l) => l.slice(2)).join('\n')
    assert.deepEqual((await build([{ from: 'client_1', to: 'a' }], `${text}\n`)).errors.map((e) => e.message), [])
  })
}

module.exports = { managedChecks }
