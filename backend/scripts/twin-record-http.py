#!/usr/bin/env python3
"""Records test/twins/http (the server part and the reader's http client): FastAPI under uvicorn, called with httpx.

Usage: python scripts/twin-record-http.py
Needs fastapi, uvicorn and httpx, installed outside the repo. One server per case, so each starts with empty memory.
"""

import importlib.util
import json
import pathlib
import sys

FOLDER = pathlib.Path(__file__).resolve().parent.parent / "test" / "twins" / "http"


def main():
    spec = importlib.util.spec_from_file_location("twin_cloud", pathlib.Path(__file__).parent / "twin-record-cloud.py")
    shared = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(shared)
    real = {"__name__": "twin_real"}
    exec((FOLDER / "real.py").read_text(), real)
    helpers = (FOLDER.parent / "cloud_helpers.py").read_text()
    source, cases = (FOLDER / "routes.py").read_text(), {}
    for case in json.loads((FOLDER / "cases.json").read_text()):
        space = real["setup"](0, case, source)
        exec(helpers, space)
        exec(shared.program(case["steps"]), space)
        cases[case["name"]] = space["out"]
    lines = ",\n".join(f"  {json.dumps(k)}: {json.dumps(v)}" for k, v in cases.items())
    (FOLDER / "cases.recorded.json").write_text(f'{{"recorded_with": {json.dumps(real["PRODUCT"])}, "cases": {{\n{lines}\n}}}}\n')
    print(len(cases), file=sys.stderr)


if __name__ == "__main__":
    main()
