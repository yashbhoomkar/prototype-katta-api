#!/usr/bin/env python3
"""Records what a REAL Varnish 7.7 does for the cases of test/twins/cdn/varnish.json (42-COMPONENT-ALGORITHMS.md C).

Usage: python3 scripts/twin-record-cdn.py <scratch dir>   (needs the Docker image varnish:7.7; standard library only)
Why Varnish: the freshness rules (RFC 9111) are what a CDN and a cache server share. What is CloudFront's own (cookies,
what reaches the origin) is in cloudfront.json from AWS's documentation. Why only 127.0.0.1: nothing may leave.
"""

import http.client
import http.server
import json
import pathlib
import subprocess
import sys
import threading
import time

CASES = pathlib.Path(__file__).resolve().parent.parent / "test" / "twins" / "cdn"
ORIGIN, PORT, NAME = 18301, 18300, "twin-front-varnish"
# Why a shared dict: a step changes what the origin sends next; the version shows which fetch a viewer got
STATE = {"version": 0, "headers": {}, "status": 200}


class Origin(http.server.BaseHTTPRequestHandler):
    def answer(self):
        STATE["version"] += 1
        body = str(STATE["version"]).encode()
        self.send_response(STATE["status"])
        for k, v in STATE["headers"].items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    do_GET = do_POST = do_HEAD = answer

    def log_message(self, *a):
        pass


def request(method, path, headers):
    conn = http.client.HTTPConnection("127.0.0.1", PORT, timeout=15)
    conn.request(method, path, headers=headers)
    r = conn.getresponse()
    body = r.read().decode()
    conn.close()
    return [r.status, int(body) if body.isdigit() else None, r.getheader("Set-Cookie")]


def run(case, scratch):
    STATE.update(version=0, headers={}, status=200)
    vcl = scratch / "default.vcl"
    vcl.write_text(f'vcl 4.1;\nbackend default {{ .host = "127.0.0.1"; .port = "{ORIGIN}"; }}\n')
    vcl.chmod(0o644)
    subprocess.run(["docker", "rm", "-f", NAME], capture_output=True)
    subprocess.run(["docker", "run", "-d", "--name", NAME, "--network", "host", "-v", f"{vcl}:/etc/varnish/default.vcl:ro",
                    "--entrypoint", "varnishd", "varnish:7.7", "-F", "-a", f"127.0.0.1:{PORT}", "-f",
                    "/etc/varnish/default.vcl", "-t", "60", "-p", "default_grace=0", "-s", "malloc,32m"],
                   check=True, capture_output=True)
    try:
        for _ in range(100):
            try:
                c = http.client.HTTPConnection("127.0.0.1", PORT, timeout=1)
                c.connect()
                c.close()
                break
            except OSError:
                time.sleep(0.1)
        time.sleep(1)
        out = []
        for step in case["steps"]:
            if step[0] == "origin":
                STATE.update(headers=step[1], status=step[2] if len(step) > 2 else 200)
                out.append(None)
            elif step[0] == "wait":
                time.sleep(step[1])
                out.append(None)
            else:
                out.append(request(step[0], step[1], step[2] if len(step) > 2 else {}))
        return out
    finally:
        subprocess.run(["docker", "rm", "-f", NAME], capture_output=True)


if __name__ == "__main__":
    server = http.server.ThreadingHTTPServer(("127.0.0.1", ORIGIN), Origin)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    cases = json.loads((CASES / "varnish.json").read_text())
    answers = {c["name"]: run(c, pathlib.Path(sys.argv[1]).resolve()) for c in cases}
    (CASES / "varnish.recorded.json").write_text(json.dumps({"product": "Varnish 7.7", "cases": answers}, indent=1) + "\n")
    print(len(answers))
