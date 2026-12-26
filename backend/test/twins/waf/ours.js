// Runs the firewall cases (AWS WAF's documentation; no firewall on this machine reads its rules) on our part.
const { twin, main } = require('../frontKit')

const PROGRAM = `
class Backend:
    copies = [1]
    down = False
    def handle(self, request, ctx):
        return JSONResponse({})

def run(case):
    sim = Sim()
    sim.parts["app"] = Backend()
    sim.add("waf", "waf", {"waf": case["waf"]}, target="app")
    sim.wire()
    out = []
    for step in case["steps"]:
        if step[0] == "wait":
            sim.advance(step[1] * 1000)
            out.append(None)
            continue
        _, count, method, path, ip = step
        out.append([sim.send("waf", method, path, client_ip=ip)[0] for _ in range(count)].count(200))
    return out
`

const mod = twin('waf', PROGRAM)
module.exports = mod
if (require.main === module) main(mod, 'waf')
