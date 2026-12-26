// Runs the load balancer twin cases on our part, shaped like scripts/twin-record-lb.py.
const { twin, main } = require('../frontKit')

// Why a stand-in backend: the cases change one copy's health, which a reader's server cannot be told to do
const PROGRAM = `
class Backend:
    def __init__(self, n):
        self.copies = list(range(1, n + 1))
        self.state = {c: "ok" for c in self.copies}
        self.down = False
    def handle(self, request, ctx):
        req, copy = request.args[0], request.kwargs["copy"]
        state = self.state[copy]
        if state == "down":
            raise ConnectRefused("down")
        if state == "slow":
            raise NoAnswer("slow")
        return JSONResponse({"copy": copy, "xff": "x-forwarded-for" in req.headers}, 500 if state == "err" else 200)
    def probe(self, copy, path, timeout_ms):
        state = self.state[copy]
        return None if state == "down" else 500 if state in ("err", "sick") else 200

def run(case):
    sim = Sim()
    group = case.get("group", {})
    block = {"algorithm": group.get("algorithm", "round_robin"), "stickiness": {"enabled": bool(group.get("sticky"))}}
    if not case.get("defaults"):
        block["health_check"] = {"interval_seconds": 5, "timeout_seconds": 2,
                                 "unhealthy_threshold": group.get("unhealthy", 2), "healthy_threshold": group.get("healthy", 2)}
    lb = {"rules": [{"forward_to": "app"}], "target_groups": {"app": block}}
    if case.get("timeout_s"):
        lb["timeout_seconds"] = case["timeout_s"]
    app = sim.parts["app"] = Backend(case["copies"])
    sim.add("load-balancer", "lb", {"load_balancer": lb})
    sim.wire()
    out, cookie = [], None
    for step in case["steps"]:
        op = step[0]
        if op in ("get", "post"):
            got = sim.send("lb", op.upper(), "/x", headers={"cookie": cookie} if cookie else None)
            status, headers, body = got
            set_cookie = {k.lower(): v for k, v in headers.items()}.get("set-cookie")
            if set_cookie:
                cookie = set_cookie.split(";")[0]
            body = body if isinstance(body, dict) else {}
            out.append([status, body.get("copy"), body.get("xff")])
            continue
        if op == "settle":
            sim.advance(35000)
        elif op == "wait":
            sim.advance(step[1] * 1000)
        else:
            app.state[step[1]] = "ok" if op == "up" else op
        out.append(None)
    return out
`

const mod = twin('load-balancer', PROGRAM)
module.exports = mod
if (require.main === module) main(mod, 'load-balancer')
