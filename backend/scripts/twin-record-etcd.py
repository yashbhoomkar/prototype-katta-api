#!/usr/bin/env python3
"""Records what a REAL etcd answers to the cases of test/twins/etcd (42-COMPONENT-ALGORITHMS.md section C).

Usage: PROTOCOL_BUFFERS_PYTHON_IMPLEMENTATION=python python scripts/twin-record-etcd.py [port]
(needs the etcd3 package, outside the repo, and a local server from etcd's GitHub release:
etcd --listen-client-urls http://127.0.0.1:12379 --advertise-client-urls http://127.0.0.1:12379)
Why this client: it is the one ours copies. Why only 127.0.0.1: the brief forbids any cloud account.
"""

import json
import pathlib
import sys
import time

import etcd3

CASES = pathlib.Path(__file__).resolve().parent.parent / "test" / "twins" / "etcd"


def main():
    client = etcd3.client(host="127.0.0.1", port=int(sys.argv[1]) if len(sys.argv) > 1 else 12379)
    version = client.status().version
    program = {"c": client, "sleep": time.sleep}
    exec((CASES / "steps.py").read_text(), program)
    for path in sorted(CASES.glob("*.json")):
        if path.name.endswith(".recorded.json"):
            continue
        out = {}
        for case in json.loads(path.read_text()):
            # Why one byte: "\0" to "\0" is etcd's way to say every key
            client.delete_prefix("/")
            for key in [m.key for _, m in client.get_all()]:
                client.delete(key)
            out[case["name"]] = program["run_case"](case)
        lines = ",\n".join(f"  {json.dumps(k)}: {json.dumps(v)}" for k, v in out.items())
        path.with_suffix(".recorded.json").write_text(f'{{"product": "etcd {version}", "cases": {{\n{lines}\n}}}}\n')
        print(path.name, len(out))


if __name__ == "__main__":
    main()
