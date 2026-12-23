// Why: the web app keeps no list of new kinds; what it reads from notes.js (pageKinds, the starting settings and client lines) must cover every
// simulated kind, or a part would have no file there
const test = require('node:test')
const assert = require('node:assert/strict')
const { drawingNotes, pageKinds } = require('../judge2/lld/notes')
const { SIMULATED } = require('../judge2/lld/submit/drawing')
const { entryArrows, fileExtension } = require('../judge2/lld/build/canvas')

test('pageKinds names every simulated block with the file type the judge expects', () => {
  const { blocks } = pageKinds()
  assert.deepEqual(Object.keys(blocks).sort(), [...SIMULATED].sort())
  // Why: Submit builds the file name from fileExtension, so the page must make the same file
  for (const block of SIMULATED) assert.equal(`.${blocks[block]}`, fileExtension(block), block)
})

test('the socket blocks are the ones a caller cannot enter by', () => {
  for (const block of Object.keys(pageKinds().blocks)) {
    const left = entryArrows([{ id: 'a', kind: block }], [{ from: 'c', to: 'a' }])
    assert.equal(left.length === 0, pageKinds().sockets.includes(block), block)
  }
})

test('the new kinds give a starting file and the line that opens them', () => {
  const parts = [{ stem: 'api', block: 'server', name: 'api', id: 'n1' }, ...['realtime-gateway', 'notification', 'workflow'].map((block, i) => ({ stem: `p${i}`, block, name: `p${i}`, id: `n${i + 2}` }))]
  const note = drawingNotes({ parts, arrows: parts.slice(1).map((p) => ({ from: 'api', to: p.stem })), endpoints: [] })
  for (const p of parts.slice(1)) assert.ok(note.start(p.stem).settings.lines.length, p.block)
  assert.deepEqual(Object.values(note.start('api').clients).map((c) => c.line), ['p0 = realtime("p0")', 'p1 = notify("p1")', 'p2 = workflow("p2")'])
})
