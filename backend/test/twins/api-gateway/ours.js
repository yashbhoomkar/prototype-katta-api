// Runs the API gateway cases (AWS's documentation; no gateway on this machine copies it) on our part.
const { twin, main } = require('../frontKit')

const PROGRAM = `
import base64, hashlib, hmac

def token(clock, claims):
    bad, expired = claims.pop("badsig", False), claims.pop("expired", False)
    body = {"iss": "https://login.test/", "aud": "api", "exp": clock.epoch_ms // 1000 + (-1 if expired else 3600), **claims}
    body = {k: v for k, v in body.items() if v is not None}
    seg = lambda v: base64.urlsafe_b64encode(json.dumps(v).encode()).decode().rstrip("=")
    head = seg({"alg": "HS256"}) + "." + seg(body)
    sig = hmac.new(b"wrong" if bad else b"s3cret", head.encode(), hashlib.sha256).digest()
    return head + "." + base64.urlsafe_b64encode(sig).decode().rstrip("=")

class Backend:
    copies = [1]
    down = False
    def __init__(self, name):
        self.name = name
    def handle(self, request, ctx):
        if self.name == "slow":
            raise NoAnswer("slow")
        return JSONResponse({"by": self.name})

def run(case):
    sim = Sim()
    for n in ("one", "two", "slow"):
        sim.parts[n] = Backend(n)
    issuer, access = "https://login.test/", None
    if case.get("pool"):
        # Why a real sign-in: the gateway must take the pool's own access token
        pool, issuer = sim.add("identity", "users", None), "users"
        ask = lambda op, *a: pool.handle(Request(op, a, {}), CallContext(sim.clock, sim.rand))
        ask("sign_up", "ann", "Passw0rd!long", {})
        access = ask("initiate_auth", "USER_PASSWORD_AUTH", {"USERNAME": "ann", "PASSWORD": "Passw0rd!long"})["AuthenticationResult"]["AccessToken"]
    config = {"api_gateway": {"routes": case["routes"], "jwt": {"issuer": issuer, "audience": "api"}}}
    sim.add("api-gateway", "gw", config, jwt_secret="s3cret")
    sim.wire()
    out = []
    for step in case["steps"]:
        if step[0] == "wait":
            sim.advance(step[1] * 1000)
            out.append(None)
            continue
        _, method, path, kw = step
        headers, more = {}, {}
        if "token" in kw:
            headers["authorization"] = "Bearer " + token(sim.clock, dict(kw["token"]))
        if "pool" in kw:
            headers["authorization"] = "Bearer " + (access if kw["pool"] else "at-000")
        if "ip" in kw:
            more["client_ip"] = kw["ip"]
        if "size" in kw:
            more["body"] = b"x" * kw["size"]
        status, _, body = sim.send("gw", method, path, headers=headers, **more)
        out.append([status, body.get("by") if isinstance(body, dict) else None])
    return out
`

const mod = twin('api-gateway', PROGRAM)
module.exports = mod
if (require.main === module) main(mod, 'api-gateway')
