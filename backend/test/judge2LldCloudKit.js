// What the tests of every cloud's library share: the coverage of its official list (cloud/ops/<cloud>.json). Why
// shared: each cloud promises the same thing, every run-time operation with its parameters, every management one a
// refusal that says where to set it.
const fs = require('fs')
const path = require('path')
const assert = require('node:assert')
const K = require('./judge2LldKit')

// the official list is the truth about what a finished service must offer
const officialList = (cloud) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'judge2', 'lld', 'cloud', 'ops', `${cloud}.json`), 'utf8')).services

// Python that checks one built world. `prelude` defines `find(service, cls)` (the class or module the reader has, or
// None), `make(service, cls)` (an object to call a method on) and `ERROR` (what a refusal raises); `elsewhere` names
// operations the list calls management that the library answers, and `skip` services checked by a test of their own.
function coverage(runtime, { cloud, library, file, parts, finished, prelude, elsewhere = [], skip = [] }) {
  const list = officialList(cloud)
  const answer = runtime.evalTrusted(`
import inspect, json
from katta.world import World
w = World(1, {"a.py": ${JSON.stringify(file)}}, parts=json.loads(${JSON.stringify(JSON.stringify(parts))}),
          latency=json.loads(${JSON.stringify(JSON.stringify(K.loadLatencyTable()))}))
from katta.sandbox.rules import CLOUD_MODULES
names = w.sandbox._facades[${JSON.stringify(library)}].__dict__
services = json.loads(${JSON.stringify(JSON.stringify(Object.fromEntries(finished.filter((id) => !skip.includes(id)).map((id) => [id, list[id].operations]))))})
elsewhere = set(json.loads(${JSON.stringify(JSON.stringify(elsewhere))}))
${prelude}
wrong, counts = [], {"run-time": 0, "management": 0}
for service, operations in services.items():
    for op in operations:
        cls, method = op["name"].rsplit(".", 1)
        counts[op["use"]] += 1
        fn = getattr(find(service, cls), method, None)
        if fn is None:
            wrong.append(op["name"] + " is missing")
        elif op["use"] == "run-time":
            have = inspect.signature(fn).parameters
            for wanted in op.get("in", {}):
                p = have.get(wanted.lstrip("*"))
                if p is None or (wanted.startswith("*")) != (p.kind == p.VAR_POSITIONAL):
                    wrong.append(op["name"] + " does not take " + wanted)
        elif op["name"] not in elsewhere:
            try:
                fn(make(service, cls))
                wrong.append(op["name"] + " did not refuse")
            except ERROR as e:
                # where it is set instead: a part's file (a function part's is its code, a database's its .sql)
                if "management operation" not in str(e) or not any(x in str(e) for x in (".yaml", ".py", ".cql", ".sql")):
                    wrong.append(op["name"] + ": " + str(e))
declared = CLOUD_MODULES[${JSON.stringify(library)}]
[wrong, counts, sorted(declared ^ {n for n in names if not n.startswith("__")})]
`)
  assert.deepStrictEqual(answer[0], [])
  // the check before running and the module itself hold one list of names
  assert.deepStrictEqual(answer[2], [])
  const ops = finished.filter((id) => !skip.includes(id)).flatMap((id) => list[id].operations)
  assert.deepStrictEqual(answer[1], { 'run-time': ops.filter((o) => o.use === 'run-time').length, management: ops.filter((o) => o.use === 'management').length })
}

module.exports = { officialList, coverage }
