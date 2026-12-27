// Shared by the front parts' twins: each case runs as one trusted Python program over the parts themselves (no reader
// code is needed to drive a balancer), and is compared step by step with what the real product answered.
const fs = require('node:fs')
const path = require('node:path')
const { isDeepStrictEqual } = require('node:util')
const { front, getPythonRuntime } = require('../judge2LldKit')
const { caseFiles, recordedPath } = require('./cases')

// Why `expect` for a docs case: no product on this machine does what the cloud documents, so the case carries the
// answer with its link and sentence, and the test holds our part to it
const expectedOf = (c, recorded) => (c.source === 'docs' ? c.expect : recorded[c.name]) || []

// `program` is Python that defines run(case) -> one answer per step
function twin(product, program) {
  async function run() {
    await getPythonRuntime()
    const rows = []
    for (const file of caseFiles(product)) {
      const cases = JSON.parse(fs.readFileSync(file, 'utf8'))
      const live = cases.some((c) => c.source !== 'docs')
      const recorded = live ? JSON.parse(fs.readFileSync(recordedPath(file), 'utf8')).cases : {}
      for (const c of cases) {
        if (c.source === 'docs' && !(c.link && c.sentence)) throw new Error(`${c.name}: a docs case needs link and sentence`)
        const real = expectedOf(c, recorded)
        const got = await front(`${program}\njson.loads(json.dumps(run(json.loads(${JSON.stringify(JSON.stringify(c))}))))`)
        const steps = c.steps.map((_, n) => n).filter((n) => !isDeepStrictEqual(real[n], got[n]))
        rows.push({ case: c.name, steps, real: steps.map((n) => real[n]), ours: steps.map((n) => got[n]), recorded: real.length, expected: c.steps.length })
      }
    }
    return rows
  }
  // Why kept: both tests read the same rows, and our side is run only once
  let rows
  return { compare: () => (rows ||= run()) }
}

// Why: `node test/twins/<product>/ours.js` prints what differs while fixing
function main(mod, product) {
  mod.compare().then((all) => {
    const bad = all.filter((r) => r.steps.length)
    for (const r of bad) console.log(`${r.case} [${r.steps}]\n  real ${JSON.stringify(r.real)}\n  ours ${JSON.stringify(r.ours)}`)
    console.log(`${product}: ${all.length} cases, ${bad.length} differ`)
    process.exit(0)
  })
}

module.exports = { twin, main, path }

// For the services with no HTTP in front (no product here copies their cloud API): a step is one operation of a part,
// {part, op, args, pick}; "$n.a.b" in args is a value from step n's answer, and `pick` names what of the answer counts
const PARTS_PROGRAM = `
def dig(v, path):
    # Why the empty path: an answer that is one word is picked whole
    if not path:
        return v
    for key in path.split("."):
        if isinstance(v, list):
            v = v[int(key)] if int(key) < len(v) else None
        elif isinstance(v, dict):
            v = v.get(key)
        else:
            v = None
    return v

def run(case):
    sim = Sim()
    for name, (kind, config, *spec) in case["parts"].items():
        # Why a third element: some behaviour follows the drawn service (component)
        sim.add(kind, name, config, **(spec[0] if spec else {}))
        # Why: the world hands a part the datetime class readers see; a part alone has none
        sim.parts[name]._datetime = __import__("datetime").datetime
        if hasattr(sim.parts[name], "_cause"):
            sim.parts[name]._cause = type("NoCause", (), {"ids": None})()
    # Why: a part that checks others' health reaches them through the network
    sim.wire()
    out, raw = [], []
    fill = lambda a: dig(raw[int(a[1:].split(".")[0])], a.split(".", 1)[1]) if isinstance(a, str) and a[:1] == "$" else a
    for step in case["steps"]:
        got = None
        if "do" in step:
            # Why apart from op: what a test or the world does to a part (a client connects, a task is reported)
            got = getattr(sim.parts[step["part"]], step["do"])(*[fill(a) for a in step.get("args", [])])
            out.append([dig(got, p) for p in step["pick"]] if "pick" in step else "ok")
        elif "wait" in step:
            sim.advance(step["wait"] * 1000)
            out.append(None)
        else:
            try:
                args = tuple(fill(a) for a in step.get("args", []))
                got = sim.parts[step["part"]].handle(Request(step["op"], args, step.get("kwargs", {})), CallContext(sim.clock, sim.rand))
                out.append([dig(got, p) for p in step["pick"]] if "pick" in step else "ok")
            except Exception as e:
                response = getattr(e, "response", None)
                out.append({"error": response["Error"]["Code"] if response else type(e).__name__})
        raw.append(got)
    return out
`
Object.assign(module.exports, { PARTS_PROGRAM })
