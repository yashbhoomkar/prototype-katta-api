'use strict'
// Why this file exists: the connection note must appear only past the database's own limit and must never change a verdict.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { connectionNotes, POOL_PER_COPY } = require('../judge2/hld/load/connectionNotes')
const { capacityOf } = require('../judge2/hld/load')
const { prepareProblem, judgeDesign } = require('../judge2/hld')
const { createNodeStore } = require('../judge2/hld/load/nodeStore')
const { bandResult } = require('../judge2/hld/submit/band')
const { parseYaml } = require('../judge2/hld/load')
const { capacity, client, server, part, arrows, design } = require('./judge2-hld-kit')

// Why read from the file: the tests must follow capacity.yaml, not repeat its numbers
const limitOf = (kind) => capacityOf(capacity, kind, 'max_connections', {}).perUnit
// Why the count that exactly fills a SQL node: one copy more is the first one over it
const FULL = Math.floor(limitOf('sql_database') / POOL_PER_COPY)

// Why a helper: every case is some callers that all point at one target
const notesFor = (callers, target) => connectionNotes(design([...callers, target], arrows(...callers.map((c) => [c.id, target.id]))), capacity)
// Why sizes on the target: shards and replicas must not lower the count per node
const sql = (sizes) => part('db', 'sql-database', sizes)

// Why: the edge of the rule, and shards must not divide the connections
test('a node exactly full gets no note; one copy more gets one, shards or not', () => {
  assert.deepEqual(notesFor([server('api', FULL)], sql()), [])
  const [note, ...rest] = notesFor([server('api', FULL + 1)], sql({ shards: 4, replicas: 2 }))
  assert.equal(rest.length, 0)
  assert.equal(note.code, 'many_connections')
  assert.equal(note.part, 'db')
  assert.match(note.message, new RegExp(`^${FULL + 1} servers keep about .* each node of this database; .*not a failure.*pooler`))
})

// Why: two tiers share one database node, and the text must name both
test('servers and workers add up', () => {
  const half = Math.floor(FULL / 2) + 1
  const [note] = notesFor([server('api', half), part('w', 'worker', { copies: half })], sql())
  assert.match(note.message, new RegExp(`^${half * 2} servers and workers `))
  assert.match(note.message, /give each server and worker a smaller pool/)
})

// Why: a function is not a long-lived process with a pool, and a key-value table has no connection limit
test('functions and kinds without the limit give none', () => {
  assert.deepEqual(notesFor([part('fn', 'function', { copies: FULL * 10 })], sql()), [])
  assert.deepEqual(notesFor([server('api', FULL * 10)], part('kv', 'key-value-store')), [])
})

// Why: a cache has its own limit, no pooler advice, thousands separators, and the reader's label when there is one
test('a cache note uses the label and only the smaller pool', () => {
  const copies = Math.floor(limitOf('cache') / POOL_PER_COPY) + 1
  const [note] = notesFor([server('api', copies)], { ...part('c', 'cache'), name: 'link cache' })
  assert.match(note.message, /^1,501 servers keep about 15,010 connections open to each node of link cache; one node takes 15,000\./)
  assert.ok(!note.message.includes('pooler'))
})

// Why a correct drawing that is over the limit: it must still be accepted with no failed test, and Run and Submit must both say the note
test('the judge adds the note and the drawing is still accepted', async () => {
  const store = createNodeStore()
  const file = 'airbnb-reviews/hld/designs/correct/sql-cache-three-zones.yaml'
  const doc = parseYaml(await store.readText(file), file)
  for (const mode of ['run', 'submit']) {
    const result = judgeDesign(await prepareProblem({ problem: 'airbnb-reviews', store, mode }), doc)
    assert.equal(result.verdict, 'design_accepted')
    assert.ok(result.tests.every((t) => t.status !== 'fail'))
    const shown = mode === 'submit' ? bandResult(result) : result
    assert.equal(shown.warnings.filter((w) => w.code === 'many_connections').length, 1)
  }
})
