// Stage 2, wiring (21-JUDGE-REWRITE.md section 7.1, 23-LLD-JUDGE-PLAN.md section 4): the calls in the code
// (`sql("links_db")`, `redis(...)`, `http(...)`, `queue(...)`, ...), the routing rules of the load balancer and
// gateway files, a queue-fed function's timeout, a schedule's target and every dead-letter queue must follow arrows
// of the canvas. Any finding is a Wiring Error naming the file, the line and, when drawing it fixes it, the arrow.
//
// The findings come from the world build/ built (katta/wiring.py and the parts' own NotWiredError checks): the calls
// are found in the reader's syntax tree, and a table or queue name becomes a part only once the parts exist.
const { sortViolations } = require('../build/build')

// built: buildDesign's result. Returns { ok, stage, errors }.
// Why it refuses a design that did not build: the first failing stage is the verdict (21 section 7.1), and wiring
// findings of files that do not parse would point at code that cannot run.
function checkWiring(built) {
  if (!built || !built.ok) throw new Error('wiring is checked only for a design that built')
  const errors = sortViolations(built.wiringFound).map((v) => ({
    kind: 'wiring',
    verdict: 'Wiring Error',
    file: v.file ?? null,
    line: v.line ?? null,
    column: v.column ?? null,
    rule: v.rule,
    message: v.message,
    ...(v.arrow ? { arrow: v.arrow } : {}),
  }))
  return { ok: errors.length === 0, stage: 'wiring', errors }
}

module.exports = { checkWiring }
