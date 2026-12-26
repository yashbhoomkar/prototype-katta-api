#!/usr/bin/env node
// Records what one real Kafka broker answers to the cases of test/twins/kafka.
// Usage: KAFKA_BOOTSTRAP=127.0.0.1:<port> TWIN_PYTHON=<python with kafka-python 2.0> node scripts/twin-record-kafka.js
// Start an apache/kafka container first, one KRaft broker that advertises that address, with
// KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR=1, KAFKA_GROUP_INITIAL_REBALANCE_DELAY_MS=0 and auto topic creation off.
// Why a local broker only: a recording must never touch a cloud account.
const fs = require('node:fs')
const { execFileSync } = require('node:child_process')
const { caseFiles, recordedPath } = require('../test/twins/pyCases')
const { program } = require('../test/twins/kafka/run')

const SERVER = process.env.KAFKA_BOOTSTRAP || ''
if (!/^(127\.0\.0\.1|localhost):\d+$/.test(SERVER)) throw new Error('set KAFKA_BOOTSTRAP to a local broker')

// Why a shim: our `stream(name)` is one handle for kafka-python's producer and consumer, so the same case text runs on
// both. Topic and group names carry the case's name and the run, so no case reads another's records.
const REAL = (c, run) => `import json, time, logging, threading
logging.disable(logging.CRITICAL)
from kafka import KafkaProducer, KafkaConsumer, TopicPartition as _TP, OffsetAndMetadata as _OAM
from kafka.admin import KafkaAdminClient, NewTopic

_SERVER = ${JSON.stringify(SERVER)}
_PREFIX = ${JSON.stringify(`${run}-${c.name}-`)}
_admin = KafkaAdminClient(bootstrap_servers=_SERVER)
_admin.create_topics([NewTopic(_PREFIX + "events", ${c.partitions || 1}, 1)])
time.sleep(0.5)
_opened = []

def TopicPartition(topic, partition):
    return _TP(_PREFIX + topic, partition)

def OffsetAndMetadata(offset, metadata):
    return _OAM(offset, metadata)

def _bytes(v):
    if v is None or isinstance(v, (bytes, bytearray)):
        return v
    return v.encode() if isinstance(v, str) else json.dumps(v).encode()

# Why this default: ours gives a consumer back what the producer gave (text as text, JSON as values)
def _back(raw):
    if raw is None:
        return None
    text = raw.decode()
    try:
        return json.loads(text) if text[:1] in "{[0123456789" else text
    except ValueError:
        return text

class stream:
    def __init__(self, name):
        self.topic = _PREFIX + name
        self._made = None

    @property
    def _producer(self):
        if self._made is None:
            self._made = KafkaProducer(bootstrap_servers=_SERVER, max_block_ms=3000)
            _opened.append(self._made)
        return self._made

    def send(self, key=None, value=None, partition=None, timestamp_ms=None, headers=None):
        future = self._producer.send(self.topic, key=_bytes(key), value=_bytes(value), partition=partition,
                                     timestamp_ms=timestamp_ms, headers=headers)
        # Why waited for here: ours has sent by the time send() returns
        try:
            future.get(timeout=10)
        except Exception:
            pass
        return future

    def flush(self, timeout=None):
        self._producer.flush()

    def partitions_for(self, topic=None):
        return self._producer.partitions_for(self.topic)

    def consumer(self, **configs):
        configs.setdefault("value_deserializer", _back)
        configs.setdefault("key_deserializer", _back)
        if configs.get("group_id") is not None:
            configs["group_id"] = _PREFIX + configs["group_id"]
        if "max_poll_interval_ms" in configs:
            configs.setdefault("session_timeout_ms", 6000)
            configs.setdefault("heartbeat_interval_ms", 200)
        else:
            configs.setdefault("heartbeat_interval_ms", 200)
        c = KafkaConsumer(self.topic, bootstrap_servers=_SERVER, **configs)
        _opened.append(c)
        return c`

// Why a run number: topics of an earlier recording may still be on the broker
const run = `r${process.pid}`

// Why its own settle for the real broker: one poll blocks until the other members of the group poll too, so each
// member polls in its own thread until the split has been the same for a second.
const SETTLE = `def settle(*consumers):
    stop = threading.Event()
    def run_one(c):
        while not stop.is_set():
            c.poll(timeout_ms=200)
    running = [threading.Thread(target=run_one, args=(c,), daemon=True) for c in consumers]
    for t in running:
        t.start()
    count, same, last = len(consumers[0].partitions_for_topic(TOPIC)), 0, None
    for _ in range(150):
        time.sleep(0.2)
        held = sorted(sorted(tp.partition for tp in c.assignment()) for c in consumers)
        flat = sorted(p for h in held for p in h)
        same = same + 1 if held == last and flat == list(range(count)) else 0
        last = held
        if same >= 8:
            break
    stop.set()
    for t in running:
        t.join()
    return held if same >= 8 else "not settled"

`
for (const file of caseFiles('kafka')) {
  const cases = {}
  for (const c of JSON.parse(fs.readFileSync(file, 'utf8'))) {
    console.log(c.name)
    const code = `${program(c, REAL(c, run)).replace('TOPIC = "events"', `TOPIC = ${JSON.stringify(`${run}-${c.name}-events`)}`).replace('s = stream(TOPIC)', 's = stream("events")').replace('def handle():', `${SETTLE}def handle():`)}
print(json.dumps(handle()), flush=True)
import os
os._exit(0)
`
    if (process.env.TWIN_DUMP) fs.writeFileSync(`${process.env.TWIN_DUMP}/${c.name}.py`, code)
    cases[c.name] = JSON.parse(execFileSync(process.env.TWIN_PYTHON || 'python3', ['-'], { input: code, encoding: 'utf8', timeout: 90000 }))
  }
  const body = Object.entries(cases).map(([name, r]) => `  ${JSON.stringify(name)}: ${JSON.stringify(r)}`).join(',\n')
  fs.writeFileSync(recordedPath(file), `{"recorded_with": "Apache Kafka 4 (apache/kafka, one KRaft broker) with kafka-python 2.0", "cases": {\n${body}\n}}\n`)
}
