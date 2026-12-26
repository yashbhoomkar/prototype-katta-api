#!/usr/bin/env python3
"""Records what a REAL CoreDNS answers for the zones of test/twins/dns/coredns.json (42-COMPONENT-ALGORITHMS.md C).

Usage: python3 scripts/twin-record-dns.py <scratch dir>   (needs the Docker image coredns/coredns; standard library only)
Why a hand-written client: a name lookup is a few dozen bytes; no DNS package is needed. A record that points at a part
gets one made-up address per part, so the answer can be read back as the part's name. Why only 127.0.0.1: nothing leaves.
"""

import json
import pathlib
import socket
import struct
import subprocess
import sys
import time

CASES = pathlib.Path(__file__).resolve().parent.parent / "test" / "twins" / "dns"
PORT, NAME = 18453, "twin-front-coredns"


def ask(name):
    """[rcode, address or None, smallest TTL of the answer or None]."""
    q = struct.pack(">HHHHHH", 7, 0x0100, 1, 0, 0, 0) + b"".join(bytes([len(p)]) + p.encode() for p in name.split(".")) \
        + b"\0" + struct.pack(">HH", 1, 1)
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.settimeout(3)
    s.sendto(q, ("127.0.0.1", PORT))
    data = s.recv(4096)
    s.close()
    _, flags, _, answers, _, _ = struct.unpack(">HHHHHH", data[:12])

    def skip(i):
        while data[i]:
            if data[i] >= 192:
                return i + 2
            i += data[i] + 1
        return i + 1

    i = skip(12) + 4
    address, ttls = None, []
    for _ in range(answers):
        i = skip(i)
        kind, _, ttl, size = struct.unpack(">HHIH", data[i:i + 10])
        ttls.append(ttl)
        if kind == 1:
            address = socket.inet_ntoa(data[i + 10:i + 14])
        i += 10 + size
    return [{0: "NOERROR", 2: "SERVFAIL", 3: "NXDOMAIN"}.get(flags & 15, str(flags & 15)), address, min(ttls) if ttls else None]


def run(case, scratch):
    parts = sorted({r["target"] for r in case["records"] if r["type"] != "CNAME"})
    ips = {p: f"10.0.0.{i + 1}" for i, p in enumerate(parts)}
    lines = ["$ORIGIN example.test.", "@ 3600 IN SOA ns.example.test. a.example.test. 1 7200 3600 1209600 60"]
    for r in case["records"]:
        value = ips[r["target"]] if r["type"] != "CNAME" else r["target"] + ".example.test."
        lines.append(f"{r['name']} {r.get('ttl_seconds', 60)} IN {'CNAME' if r['type'] == 'CNAME' else 'A'} {value}")
    (scratch / "zone").write_text("\n".join(lines) + "\n")
    (scratch / "Corefile").write_text(f"example.test:{PORT} {{\n  bind 127.0.0.1\n  file /dns/zone\n}}\n")
    scratch.chmod(0o755)
    for f in ("zone", "Corefile"):
        (scratch / f).chmod(0o644)
    subprocess.run(["docker", "rm", "-f", NAME], capture_output=True)
    subprocess.run(["docker", "run", "-d", "--name", NAME, "--network", "host", "-v", f"{scratch}:/dns:ro",
                    "coredns/coredns", "-conf", "/dns/Corefile"], check=True, capture_output=True)
    try:
        for _ in range(50):
            try:
                ask("example.test")
                break
            except OSError:
                time.sleep(0.1)
        names = {v: k for k, v in ips.items()}
        out = []
        for name in case["steps"]:
            rcode, address, ttl = ask(name)
            out.append([rcode, names.get(address), ttl if address else None])
        return out
    finally:
        subprocess.run(["docker", "rm", "-f", NAME], capture_output=True)


if __name__ == "__main__":
    scratch = pathlib.Path(sys.argv[1]).resolve() / "dns"
    scratch.mkdir(exist_ok=True)
    cases = json.loads((CASES / "coredns.json").read_text())
    answers = {c["name"]: run(c, scratch) for c in cases}
    (CASES / "coredns.recorded.json").write_text(json.dumps({"product": "CoreDNS", "cases": answers}, indent=1) + "\n")
    print(len(answers))
