// tests: the event stream part simulator and the reader's `stream` client (plan phase L4c, 24-FORMATS.md section 10):
// kafka-python's send and KafkaConsumer, murmur2 partitioning, propagation and retention on the simulated clock,
// consumer groups with commits, auto commit, range assignment and rebalances, seeks, errors, faults, the file checks
// with their lines, and determinism.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { runWorld, streamPart, getPythonRuntime } = require('./judge2LldKit')

before(async () => { await getPythonRuntime() })

// Why three partitions and a one-hour topic: groups need more partitions than members, retention needs a short topic.
const FILE = `# scores.yaml
topics:
  scores:
    retention_hours: 24
    consumer_groups: [board]
  clicks:
    retention_hours: 1
`
const store = (text = FILE, partitions = 3) => streamPart('scores', text, partitions)
const prelude = `from katta import stream, TopicPartition, OffsetAndMetadata, KafkaError, KafkaTimeoutError, CommitFailedError, IllegalStateError
s = stream("scores")
saved = {}
def vals(batch):
    return sorted([r.value for recs in batch.values() for r in recs], key=str)
def drain(c, n, polls=6):
    got = []
    for _ in range(polls):
        got += [r.value for recs in c.poll(timeout_ms=1000).values() for r in recs]
        if len(got) >= n:
            break
    return sorted(got, key=str)
def err(fn):
    try:
        fn()
        return "ok"
    except (KafkaError, AssertionError, TypeError) as e:
        return type(e).__name__ + ": " + str(e)
`

// Runs several calls and returns their traces, failing on any trace error.
async function steps(body, calls, parts = [store()], opts = {}) {
  const { result } = await runWorld({ code: prelude + body, parts, calls, ...opts })
  assert.ok(result.ok, `world refused: ${JSON.stringify(result.violations)}`)
  for (const t of result.traces) assert.strictEqual(t.error, null, JSON.stringify(t.error))
  return result
}
const one = async (body, opts = {}) => (await steps(body, [{ module: 'app', function: 'handle' }], opts.parts, opts)).traces[0]

async function fileRefusal(parts) {
  const { result } = await runWorld({ code: 'def handle():\n    return 1\n', parts })
  assert.strictEqual(result.ok, false, 'expected a refusal')
  return result.violations[0]
}

// ---- produce ----------------------------------------------------------------------------------------------------

// Why: kafka-python's own partitioner (24 10.2, Decision 7): the Java-compatibility vectors of kafka-python's test
// suite pin murmur2 exactly, so a key lands on the partition production would pick.
test('murmur2 partitioner matches kafka-python and Java Kafka on their published vectors', async () => {
  const rt = await getPythonRuntime()
  const out = rt.evalTrusted(`
from katta.parts.stream_log import murmur2, partition_for_key
[[partition_for_key(b, 1000) for b in (b"", b"a", b"ab", b"abc", b"123456789", b"\\x00 ")], murmur2(b"21")]
`)
  assert.deepStrictEqual(out[0], [681, 524, 434, 107, 566, 742])
  assert.strictEqual(out[1], (-973932308) >>> 0)   // Java's Utils.murmur2("21") as an unsigned int
})

// Why: send returns kafka-python's future; get() gives RecordMetadata; one key always goes to one partition with
// offsets growing there; the key and value come back as they were sent (24 10.3).
test('send: a future of RecordMetadata; a key always picks the same partition; offsets grow per partition', async () => {
  const t = await one(`
def handle():
    out = []
    f = s.send("match-7", {"player": "ana", "pts": 3})
    md = f.get(timeout=10)
    out.append([f.succeeded(), f.is_done, md.topic, md.offset, md.topic_partition == TopicPartition("scores", md.partition)])
    parts = [s.send("match-7", {"pts": i}).get().partition for i in range(5)]
    out.append(len(set(parts)) == 1 and parts[0] == md.partition)
    out.append([s.send("match-7", b"raw").get().offset for _ in range(2)])
    out.append(sorted(set(s.send("k%d" % i, i).get().partition for i in range(30))))
    out.append(sorted(s.partitions_for("scores")))
    seen = []
    s.send(key="x", value="v").add_callback(lambda m: seen.append(m.offset))
    out.append(seen)
    return out
`)
  const r = t.response
  assert.deepStrictEqual(r[0], [true, true, 'scores', 0, true])
  assert.strictEqual(r[1], true)
  assert.deepStrictEqual(r[2], [6, 7])
  assert.deepStrictEqual(r[3], [0, 1, 2])
  assert.deepStrictEqual(r[4], [0, 1, 2])
  assert.strictEqual(r[5].length, 1)
})

// ---- consume ----------------------------------------------------------------------------------------------------

// Why: a record reaches consumers after the propagation delay of capacity.yaml (a poll right after a send finds none),
// and a poll with a timeout waits on the simulated clock; a new group starts from `latest` by default (24 10.2: "my
// consumer sees nothing"), `earliest` reads everything, any other policy raises NoOffsetForPartitionError.
test('poll: propagation delay, waiting on the clock, latest by default, earliest, and no reset policy', async () => {
  const t = await one(`
from katta import NoOffsetForPartitionError
def handle():
    out = []
    s.send("a", 1)
    s.send("b", 2)
    early = s.consumer(group_id="g1", auto_offset_reset="earliest")
    out.append(early.poll())
    out.append(drain(early, 2))
    late = s.consumer(group_id="g2")
    out.append(late.poll(timeout_ms=500))
    s.send("c", 3)
    out.append(vals(late.poll(timeout_ms=1000)))
    none = s.consumer(group_id="g3", auto_offset_reset="none")
    try:
        none.poll()
    except NoOffsetForPartitionError as e:
        out.append("no offset")
    return out
`)
  assert.deepStrictEqual(t.response, [{}, [1, 2], {}, [3], 'no offset'])
  const polls = t.hops.filter((h) => h.operation === 'Poll' && h.detail).map((h) => [h.detail.group, h.detail.waited_ms])
  assert.ok(polls[1][1] > 0 && polls[1][1] < 200, `waited ${polls[1][1]}`)   // until the first record propagated
  assert.deepStrictEqual(polls.find(([g]) => g === 'g2'), ['g2', 500])       // nothing new for latest: the whole timeout
})

// Why: committing after processing is what makes reading at-least-once (24 10.2): a consumer that stops before its
// commit leaves the records to be read again by the next member; after a commit they are not.
test('commit: records polled but not committed are read again by the next consumer; committed ones are not', async () => {
  const r = await steps(`
def setup():
    for i in range(4):
        s.send("k%d" % i, i)
    return 1
def crash():
    c = s.consumer(group_id="board", auto_offset_reset="earliest", enable_auto_commit=False)
    got = drain(c, 4)
    c.close()   # no commit: as if the process died after processing
    return got
def done():
    c = s.consumer(group_id="board", auto_offset_reset="earliest", enable_auto_commit=False)
    got = drain(c, 4)
    c.commit()
    out = [got, sorted((tp.partition, c.committed(tp)) for tp in c.assignment())]
    c.commit(offsets={TopicPartition("scores", 0): OffsetAndMetadata(0, "")})
    out.append(c.committed(TopicPartition("scores", 0)))
    c.commit()
    c.close()
    return out
def after():
    c = s.consumer(group_id="board", auto_offset_reset="earliest", enable_auto_commit=False)
    return vals(c.poll(timeout_ms=1000))
`, [{ module: 'app', function: 'setup' }, { module: 'app', function: 'crash', advance_ms: 1000 },
    { module: 'app', function: 'done' }, { module: 'app', function: 'after' }])
  const res = r.traces.map((t) => t.response)
  assert.deepStrictEqual(res[1], [0, 1, 2, 3])
  assert.deepStrictEqual(res[2][0], [0, 1, 2, 3])
  const ends = r.part_stats.scores.topics.scores.end_offsets
  assert.deepStrictEqual(res[2][1], ends.map((e, p) => [p, e]))
  assert.strictEqual(res[2][2], 0)
  assert.deepStrictEqual(res[3], [])
})

// Why: auto commit is on by default (Decision 9): positions are committed at a poll once the interval (5 s) has passed,
// and on close; before that a crash repeats the records.
test('auto commit: commits at a poll after the interval and on close', async () => {
  const r = await steps(`
def setup():
    for i in range(3):
        s.send("k%d" % i, i)
    saved["c"] = s.consumer(group_id="auto", auto_offset_reset="earliest")
    return drain(saved["c"], 3)
def committed():
    c = saved["c"]
    return sorted(c.committed(TopicPartition("scores", p)) or 0 for p in range(3))
def again():
    saved["c"].poll()
    return 1
def close():
    s.send("k9", 9)
    c = saved["c"]
    c.poll(timeout_ms=1000)
    c.close()
    d = s.consumer(group_id="auto", auto_offset_reset="earliest")
    return vals(d.poll(timeout_ms=1000))
`, [{ module: 'app', function: 'setup' }, { module: 'app', function: 'committed' },
    { module: 'app', function: 'again', advance_ms: 5000 }, { module: 'app', function: 'committed' },
    { module: 'app', function: 'close' }])
  const res = r.traces.map((t) => t.response)
  assert.deepStrictEqual(res[0], [0, 1, 2])
  assert.deepStrictEqual(res[1], [0, 0, 0])            // nothing committed yet
  assert.strictEqual(res[3].reduce((a, b) => a + b, 0), 3)   // committed at the poll after 5 s
  assert.deepStrictEqual(res[4], [])                   // close committed k9 too: the next member reads nothing
})

// Why: one partition is read by one member of a group (24 10.2); kafka-python's range assignor gives the first member
// (by member id) the extra partition; after a rebalance an old member's commit fails until it polls again, and a
// member silent past max_poll_interval_ms loses its partitions (24 10.3).
test('groups: range assignment, rebalance on join, CommitFailedError for a stale member, max_poll_interval_ms', async () => {
  const r = await steps(`
def handle():
    out = []
    a = s.consumer(group_id="split", auto_offset_reset="earliest", enable_auto_commit=False)
    out.append(list(a.assignment()))
    a.poll()
    out.append(sorted(tp.partition for tp in a.assignment()))
    b = s.consumer(group_id="split", auto_offset_reset="earliest", enable_auto_commit=False)
    b.poll()
    out.append(err(a.commit))
    a.poll()
    both = sorted([len(a.assignment()), len(b.assignment())])
    out.append([both, sorted(tp.partition for tp in a.assignment() | b.assignment())])
    out.append(err(a.commit))
    other = s.consumer(group_id="other", auto_offset_reset="earliest")
    other.poll()
    out.append(len(other.assignment()))
    saved["a"], saved["b"] = a, b
    return out
def later():
    b = saved["b"]
    b.poll()
    return [len(b.assignment()), err(saved["a"].commit)]
`, [{ module: 'app', function: 'handle' }, { module: 'app', function: 'later', advance_ms: 300001 }])
  const [r0, r1] = r.traces.map((t) => t.response)
  assert.deepStrictEqual(r0[0], [])
  assert.deepStrictEqual(r0[1], [0, 1, 2])
  assert.match(r0[2], /^CommitFailedError: Commit cannot be completed since the group has already rebalanced/)
  assert.deepStrictEqual(r0[3], [[1, 2], [0, 1, 2]])
  assert.strictEqual(r0[4], 'ok')
  assert.strictEqual(r0[5], 3)
  assert.deepStrictEqual(r1[0], 3)                     // a went silent past 300 s: b holds every partition
  assert.match(r1[1], /^CommitFailedError/)
})

// Why: seek is how a reader replays (24 10.3); before the first poll nothing is assigned, so position and seek raise
// IllegalStateError, a classic surprise kafka-python gives too.
test('seek, seek_to_beginning, seek_to_end and position; IllegalStateError before the first poll', async () => {
  const t = await one(`
def handle():
    out = []
    md = s.send("k", "v0").get()
    s.send("k", "v1")
    tp = TopicPartition("scores", md.partition)
    c = s.consumer(group_id="replay", auto_offset_reset="earliest", enable_auto_commit=False)
    out.append(err(lambda: c.seek(tp, 0)))
    out.append(err(lambda: c.position(tp)))
    out.append(drain(c, 2))
    out.append(c.position(tp))
    c.seek(tp, 1)
    out.append([r.value for r in c.poll()[tp]])
    c.seek_to_beginning()
    out.append(c.position(tp))
    c.seek_to_end(tp)
    out.append([c.position(tp), c.poll()])
    out.append(err(lambda: c.seek(tp, -1)))
    return out
`)
  const r = t.response
  assert.match(r[0], /^IllegalStateError: No current assignment for partition/)
  assert.match(r[1], /^IllegalStateError: You can only check the position for partitions assigned to this consumer/)
  assert.deepStrictEqual(r.slice(2, 7), [['v0', 'v1'], 2, ['v1'], 0, [2, {}]])
  assert.match(r[7], /^AssertionError/)
})

// Why: records older than retention_hours are gone (24 10.2); a consumer reading from earliest starts at the new log
// start, and the deleted offsets are never reused.
test('retention: records older than retention_hours are gone; offsets are never reused', async () => {
  const r = await steps(`
c = stream("clicks")
def put():
    c.send("u", "old")
    return 1
def read():
    md = c.send("u", "new").get()
    k = c.consumer(group_id="r", auto_offset_reset="earliest")
    recs = [rec for recs in k.poll(timeout_ms=1000).values() for rec in recs]
    return [md.offset, md.log_start_offset, [(x.offset, x.value) for x in recs]]
`, [{ module: 'app', function: 'put' }, { module: 'app', function: 'read', advance_ms: 3600000 }])
  assert.deepStrictEqual(r.traces[1].response, [1, 1, [[1, 'new']]])
  assert.strictEqual(r.part_stats.scores.expired_records, 1)
})

// ---- errors -----------------------------------------------------------------------------------------------------

// Why: each listed error of 24 10.4 with kafka-python's class and wording, and the client-side refusals.
test('errors: unknown topic times out after max_block_ms, size limit, bad configs, assign, iteration, commit without group', async () => {
  const t = await one(`
from katta import MessageSizeTooLargeError, KafkaConfigurationError
def handle():
    out = []
    out.append(err(lambda: stream("nope").send("k", "v")))
    out.append(stream("nope").consumer(group_id="x").poll(timeout_ms=100))
    out.append(err(lambda: s.send("k", b"x" * (1024 * 1024 + 1))))
    out.append(err(lambda: s.consumer(group_idd="x")))
    c = s.consumer(group_id="g")
    out.append(err(lambda: c.assign([TopicPartition("scores", 0)])))
    out.append(err(lambda: [m for m in c]))
    out.append(err(lambda: s.consumer().commit()))
    out.append(err(lambda: s.send(None, None)))
    out.append(err(lambda: c.subscribe(["other"])))
    c.close()
    out.append(err(c.poll))
    return out
`)
  const r = t.response
  assert.strictEqual(r[0], 'KafkaTimeoutError: Failed to update metadata after 60.0 secs.')
  assert.deepStrictEqual(r[1], {})
  assert.match(r[2], /^MessageSizeTooLargeError: The message is 1048578 bytes when serialized which is larger than the maximum/)
  assert.match(r[3], /^KafkaConfigurationError: Unrecognized configs: \{'group_idd'\}/)
  assert.strictEqual(r[4], 'IllegalStateError: Subscription to topics, partitions and pattern are mutually exclusive')
  assert.match(r[5], /^TypeError: iterating a KafkaConsumer waits forever/)
  assert.strictEqual(r[6], 'AssertionError: Requires group_id')
  assert.strictEqual(r[7], 'AssertionError: Need at least one: key or value')
  assert.match(r[8], /^KafkaConfigurationError: this consumer reads only 'scores'/)
  assert.strictEqual(r[9], 'IllegalStateError: KafkaConsumer is closed')
  const send = t.hops.find((h) => h.operation === 'Produce')
  assert.strictEqual(send.end_ms - send.start_ms, 60000)
})

// Why: with no event stream on the canvas there is no broker at all (kafka-python's NoBrokersAvailable); with
// auto_create_topics on, a topic is created when a client first names it (24 10.5).
test('no event stream gives NoBrokersAvailable; auto_create_topics creates a topic on first use', async () => {
  const { trace: none } = await runWorld({ code: `from katta import stream, NoBrokersAvailable
def handle():
    try:
        stream("x")
    except NoBrokersAvailable as e:
        return "NoBrokersAvailable: " + str(e)
`, parts: [] })
  assert.strictEqual(none.response, 'NoBrokersAvailable: NoBrokersAvailable')
  const auto = await one(`
def handle():
    md = stream("fresh").send("k", 1).get()
    return [md.topic, md.offset]
`, { parts: [store('auto_create_topics: true\ntopics:\n  scores: {}\n', 2)] })
  assert.deepStrictEqual(auto.response, ['fresh', 0])
})

// Why: a killed cluster makes send's future fail with KafkaTimeoutError after request_timeout_ms (fire-and-forget code
// loses the record), a poll returns nothing; data survives a restart; flush loses records but offsets keep counting.
test('faults: kill fails the send future and empties polls; restart keeps data; flush empties, offsets continue', async () => {
  const r = await steps(`
def put(v):
    f = s.send("k", v)
    return err(f.get) if f.failed() else f.get().offset
def read():
    c = s.consumer(auto_offset_reset="earliest")
    return vals(c.poll(timeout_ms=1000))
`, [{ module: 'app', function: 'put', args: ['a'] },
    { module: 'app', function: 'put', args: ['b'], actions: [{ part: 'scores', action: 'kill' }] },
    { module: 'app', function: 'read' },
    { module: 'app', function: 'read', actions: [{ part: 'scores', action: 'restart' }] },
    { module: 'app', function: 'put', args: ['c'], actions: [{ part: 'scores', action: 'flush' }] },
    { module: 'app', function: 'read' }])
  const res = r.traces.map((t) => t.response)
  assert.strictEqual(res[0], 0)
  assert.match(res[1], /^KafkaTimeoutError: Batch for TopicPartition/)
  assert.deepStrictEqual(res.slice(2), [[], ['a'], 1, ['c']])
  const killed = r.traces[1].hops.find((h) => h.operation === 'Produce')
  assert.strictEqual(killed.end_ms - killed.start_ms, 30000)
})

// Why: the "deliver queued messages" step reads each group's lag without a hop; the snapshot shows records and offsets.
test('deliverable work shows end offsets and each group lag; snapshot shows records and committed offsets', async () => {
  const r = await steps(`
def handle():
    for i in range(3):
        s.send("k%d" % i, i)
    c = s.consumer(group_id="board", auto_offset_reset="earliest", enable_auto_commit=False)
    c.poll(timeout_ms=1000)
    c.commit(offsets={TopicPartition("scores", 0): OffsetAndMetadata(1, "")})
    return 1
`, [{ module: 'app', function: 'handle' },
    { actions: [{ part: 'scores', action: 'deliverable' }, { part: 'scores', action: 'snapshot' }] }])
  const [work, snap] = r.action_results.map((a) => a.result)
  const ends = work[0].end_offsets
  assert.strictEqual(ends.reduce((a, b) => a + b, 0), 3)
  const board = work.find((w) => w.group === 'board')
  assert.deepStrictEqual(board.lag, ends.map((e, p) => (p === 0 ? Math.max(0, e - 1) : e)))
  assert.strictEqual(snap.topics.scores.groups.board.committed['0'], 1)
  assert.strictEqual(snap.topics.scores.partitions.flat().length, 3)
})

// ---- the file -----------------------------------------------------------------------------------------------------

// Why: a bad file names its line (24 10.5); partitions belong to the canvas, so a reader who puts them in the file is
// told where they go.
test('bad file: partitions in the file, bad retention, unknown setting, bad canvas partitions', async () => {
  let v = await fileRefusal([store('topics:\n  scores:\n    partitions: 4\n')])
  assert.deepStrictEqual([v.file, v.line], ['scores.yaml', 3])
  assert.match(v.message, /unknown setting 'partitions'; known: consumer_groups, retention_hours \(partitions are set on the canvas\)/)
  v = await fileRefusal([store('topics:\n  scores:\n    retention_hours: 0\n')])
  assert.deepStrictEqual([v.line, v.message], [3, "topic 'scores': retention_hours must be a whole number of hours, at least 1"])
  v = await fileRefusal([store('topic:\n  scores: {}\n')])
  assert.strictEqual(v.line, 1)
  v = await fileRefusal([store(FILE, 0)])
  assert.match(v.message, /partition count \(on the canvas\) must be a whole number, at least 1/)
})

// Why: "same seed, same trace" (plan section 5): null-key partitions and member ids come from the part's seeded stream.
test('determinism: the same seed gives the same partitions for null keys; the trace repeats', async () => {
  const body = `
def handle():
    return [s.send(None, i).get().partition for i in range(12)]
`
  const a = await one(body, { seed: 3 })
  const b = await one(body, { seed: 3 })
  const c = await one(body, { seed: 4 })
  assert.deepStrictEqual(a.response, b.response)
  assert.deepStrictEqual(a.hops, b.hops)
  assert.notDeepStrictEqual(a.response, c.response)
})
