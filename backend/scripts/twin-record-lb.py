#!/usr/bin/env python3
"""Records what a REAL HAProxy 3.2 does for the cases of test/twins/load-balancer (42-COMPONENT-ALGORITHMS.md C).

Usage: python3 scripts/twin-record-lb.py <scratch dir>   (needs the Docker image haproxy:3.2; standard library only)
Why HAProxy: it has active health checks, which open-source nginx lacks. Where our part copies AWS's balancer instead
(fail open, 502, no retries) the case carries `source: docs` and its expected answer comes from AWS, not from here.
Why only 127.0.0.1: nothing may leave this machine.
"""

import http.client
import http.server
import json
import pathlib
import subprocess
import sys
import threading
import time

CASES = pathlib.Path(__file__).resolve().parent.parent / "test" / "twins" / "load-balancer"
PORT = 18200
NAME = "twin-front-haproxy"
# Why 0.3 s: short enough to record quickly, long enough that a loaded machine does not miss a check
INTER = 0.3


class Copy:
    """One backend whose health a case changes. Why a real server per copy: HAProxy must see a refused connection."""

    def __init__(self, n):
        self.n, self.state, self.server = n, "ok", None
        self.up()

    def up(self):
        copy = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def answer(self):
                health = self.path == "/health"
                if copy.state == "slow" and not health:
                    time.sleep(2.5)
                status = 500 if copy.state == "err" or (copy.state == "sick" and health) else 200
                body = json.dumps({"copy": copy.n, "xff": "X-Forwarded-For" in self.headers or "x-forwarded-for" in self.headers}).encode()
                try:
                    self.send_response(status)
                    self.send_header("Content-Length", str(len(body)))
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.wfile.write(body)
                except OSError:
                    pass

            do_GET = do_POST = answer

            def log_message(self, *a):
                pass

        http.server.ThreadingHTTPServer.allow_reuse_address = True
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", PORT + self.n), Handler)
        self.server.daemon_threads = True
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def down(self):
        if self.server:
            self.server.shutdown()
            self.server.server_close()
            self.server = None


def config(case):
    g = case.get("group", {})
    algo = {"round_robin": "roundrobin", "least_outstanding_requests": "leastconn"}[g.get("algorithm", "round_robin")]
    lines = ["defaults", "  mode http", "  timeout connect 1s", "  timeout client 10s",
             f"  timeout server {case.get('timeout_s', 5)}s", "  option forwardfor", "frontend f",
             f"  bind 127.0.0.1:{PORT}", "  default_backend b", "backend b", f"  balance {algo}", "  option httpchk",
             "  http-check send meth GET uri /health", "  http-check expect status 200"]
    if g.get("sticky"):
        lines.append("  cookie SRV insert indirect nocache")
    for n in range(1, case["copies"] + 1):
        cookie = f" cookie s{n}" if g.get("sticky") else ""
        lines.append(f"  server s{n} 127.0.0.1:{PORT + n} check inter {int(INTER * 1000)}ms fall {g.get('unhealthy', 2)} "
                     f"rise {g.get('healthy', 2)}{cookie}")
    return "\n".join(lines) + "\n"


def request(method, jar):
    conn = http.client.HTTPConnection("127.0.0.1", PORT, timeout=15)
    headers = {"Cookie": jar["cookie"]} if jar.get("cookie") else {}
    conn.request(method, "/x", headers=headers)
    r = conn.getresponse()
    body = r.read()
    got = r.getheader("Set-Cookie")
    if got:
        jar["cookie"] = got.split(";")[0]
    conn.close()
    try:
        data = json.loads(body)
    except ValueError:
        data = {}
    return [r.status, data.get("copy"), data.get("xff")]


def run(case, scratch):
    copies = {n: Copy(n) for n in range(1, case["copies"] + 1)}
    cfg = scratch / "haproxy.cfg"
    cfg.write_text(config(case))
    cfg.chmod(0o644)
    subprocess.run(["docker", "rm", "-f", NAME], capture_output=True)
    subprocess.run(["docker", "run", "-d", "--name", NAME, "--network", "host", "--user", "root", "-v",
                    f"{cfg}:/usr/local/etc/haproxy/haproxy.cfg:ro", "haproxy:3.2"], check=True, capture_output=True)
    try:
        for _ in range(100):
            try:
                http.client.HTTPConnection("127.0.0.1", PORT, timeout=1).connect()
                break
            except OSError:
                time.sleep(0.05)
        # Why a wait: the first checks must have run, as our targets start healthy
        time.sleep(INTER * 2)
        out, jar = [], {}
        for step in case["steps"]:
            op = step[0]
            if op in ("get", "post"):
                out.append(request(op.upper(), jar))
                continue
            if op == "settle":
                time.sleep(INTER * 7)
            elif op == "down":
                copies[step[1]].down()
            elif op == "up":
                copies[step[1]].state = "ok"
                if not copies[step[1]].server:
                    copies[step[1]].up()
            else:
                copies[step[1]].state = op
            out.append(None)
        return out
    finally:
        subprocess.run(["docker", "rm", "-f", NAME], capture_output=True)
        for c in copies.values():
            c.down()


if __name__ == "__main__":
    scratch = pathlib.Path(sys.argv[1]).resolve()
    for path in sorted(CASES.glob("*.json")):
        if path.name.endswith(".recorded.json"):
            continue
        cases = json.loads(path.read_text())
        answers = {c["name"]: run(c, scratch) for c in cases if c.get("source") != "docs"}
        if answers:
            out = path.with_name(path.stem + ".recorded.json")
            out.write_text(json.dumps({"product": "HAProxy 3.2", "cases": answers}, indent=1) + "\n")
            print(path.name, len(answers))
