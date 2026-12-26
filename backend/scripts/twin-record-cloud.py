#!/usr/bin/env python3
"""Records what a provider's own emulator answers to the cases of test/twins/<service> (42-COMPONENT-ALGORITHMS.md C).

Usage: python scripts/twin-record-cloud.py <service> [file.json ...]
The provider's Python packages are installed outside the repo, and the emulator runs on 127.0.0.1 only: real.py of the
service holds the local address and the emulator's published development key. No cloud account is ever used.
"""

import json
import pathlib
import sys
import time

TWINS = pathlib.Path(__file__).resolve().parent.parent / "test" / "twins"


# Why the same program shape as pyCases.js: each step has its own try, so an error does not stop the case
def program(steps):
    lines = ["out = []"]
    for step in steps:
        parts = step if isinstance(step, list) else [step]
        body = "\n".join([*parts[:-1], f"out.append(plain({parts[-1]}))"])
        lines += ["try:", *("    " + x for x in body.split("\n")), "except Exception as e:", "    out.append(failure(e))"]
    return "\n".join(lines)


def main():
    folder = TWINS / sys.argv[1]
    real = {"__name__": "twin_real"}
    exec((folder / "real.py").read_text(), real)
    helpers = (TWINS / "cloud_helpers.py").read_text()
    wanted = sys.argv[2:]
    run = int(time.time()) % 100000
    number = 0
    for path in sorted(folder.glob("*.json")):
        if path.name.endswith(".recorded.json") or (wanted and path.name not in wanted):
            continue
        cases = {}
        for case in json.loads(path.read_text()):
            number += 1
            # Why a fresh suffix per case and run: nothing left over in the emulator may change an answer
            space = real["setup"](f"{run}n{number}", case)
            if (folder / "common.py").exists():
                exec((folder / "common.py").read_text(), space)
            exec(helpers, space)
            exec(program(case["steps"]), space)
            cases[case["name"]] = space["out"]
            print(case["name"], file=sys.stderr, flush=True)
        lines = ",\n".join(f"  {json.dumps(k)}: {json.dumps(v)}" for k, v in cases.items())
        path.with_suffix(".recorded.json").write_text(
            f'{{"recorded_with": {json.dumps(real["PRODUCT"])}, "cases": {{\n{lines}\n}}}}\n')
        print(path.name, len(cases))


if __name__ == "__main__":
    main()
