// Runs the DNS cases on our zone: coredns.json against CoreDNS's recording, route53.json against AWS's documentation.
const { twin, main } = require('../frontKit')

const PROGRAM = `
class Backend:
    def __init__(self, copies):
        self.copies = list(range(copies))
        self.down = False

def lookup(sim, dns, name, client):
    try:
        got = sim.parts[dns].handle(Request("RESOLVE", (name,), {"client": client}), CallContext(sim.clock, sim.rand))
    except NameNotFound as e:
        return ["SERVFAIL" if "SERVFAIL" in str(e) else "NXDOMAIN", None, None]
    return ["NOERROR", got["target"], got["ttl"]]

def run(case):
    sim = Sim()
    targets = sorted({r["target"] for r in case["records"] if r["type"] != "CNAME"})
    if "lb" not in case:
        for t in targets:
            sim.parts[t] = Backend(1)
    else:
        for t in targets:
            app = sim.parts[t + "_app"] = sim.add("server", t + "_app")
            sim.add("load-balancer", t, {"load_balancer": {"rules": [{"forward_to": t + "_app"}],
                    "target_groups": {t + "_app": {"health_check": {"path": "/", "interval_seconds": 5, "timeout_seconds": 2}}}}})
    sim.add("dns", "zone", {"dns": {"zone": "example.test", "records": case["records"]}})
    sim.wire()
    out, clients = [], 0
    for step in case["steps"]:
        if isinstance(step, str):
            clients += 1
            out.append(lookup(sim, "zone", step, str(clients)))
        elif step[0] == "kill":
            sim.parts[step[1] + "_app"].kill()
            out.append(None)
        else:
            for _ in range(step[1]):
                sim.advance(1000)
                sim.parts["zone"].tick(sim.clock.now_ms)
            out.append(None)
    return out
`

const mod = twin('dns', PROGRAM)
module.exports = mod
if (require.main === module) main(mod, 'dns')
