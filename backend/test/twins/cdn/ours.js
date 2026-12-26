// Runs the CDN cases on our part: varnish.json against Varnish's recording, cloudfront.json against AWS's documentation.
const { twin, main } = require('../frontKit')

const PROGRAM = `
class Origin:
    copies = [1]
    down = False
    def __init__(self):
        self.version, self.headers, self.status, self.seen = 0, {}, 200, None
    def handle(self, request, ctx):
        req = request.args[0]
        self.version += 1
        self.seen = {"query": dict(req.query_params), "cookie": req.headers.get("cookie"),
                     "authorization": req.headers.get("authorization"), "language": req.headers.get("accept-language"),
                     "agent": req.headers.get("user-agent")}
        return Response(str(self.version), self.status, dict(self.headers))

def run(case):
    sim = Sim()
    origin = sim.parts["origin"] = Origin()
    behavior = {"path": "*", "cache": True, "ttl": {"min_seconds": 0, "default_seconds": 60, "max_seconds": 3600},
                "cache_key": {"query_strings": "all"}, **case.get("behavior", {})}
    sim.add("cdn", "cdn", {"cdn": {"origin": "origin", "behaviors": [behavior]}})
    sim.wire()
    out = []
    for step in case["steps"]:
        if step[0] == "origin":
            origin.headers, origin.status = step[1], step[2] if len(step) > 2 else 200
            out.append(None)
        elif step[0] == "wait":
            sim.advance(step[1] * 1000)
            out.append(None)
        elif step[0] == "seen":
            out.append({k: origin.seen.get(k) for k in step[1]})
        else:
            url, _, q = step[1].partition("?")
            query = dict(p.split("=") for p in q.split("&")) if q else None
            headers = step[2] if len(step) > 2 else {}
            status, got, body = sim.send("cdn", step[0], url, query=query, headers=headers)
            got = {k.lower(): v for k, v in got.items()}
            text = None if body is None else str(body)
            out.append([status, int(text) if text and text.isdigit() else None, got.get("set-cookie")])
    return out
`

const mod = twin('cdn', PROGRAM)
module.exports = mod
if (require.main === module) main(mod, 'cdn')
