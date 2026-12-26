#!/usr/bin/env python3
"""Records what a real S3-compatible server answers to the cases of test/twins/s3 (42-COMPONENT-ALGORITHMS.md C).

Usage: python scripts/twin-record-s3.py [port]   (needs boto3, outside the repo, and a local server:
docker run -d -p 127.0.0.1:17070:7070 -e ROOT_ACCESS_KEY=test -e ROOT_SECRET_KEY=testtest -e VGW_BACKEND=posix
-e VGW_BACKEND_ARG=/data -e VGW_VERSIONING_DIR=/ver -v <dir>:/data -v <dir>:/ver versity/versitygw)
It is a gateway, not Amazon S3: where it is known to differ, S3's documentation is right and differences.yaml says so.
Why the endpoint and keys are fixed: the brief forbids any AWS endpoint.
"""

import json
import pathlib
import sys
import time

import boto3
from botocore.config import Config

CASES = pathlib.Path(__file__).resolve().parent.parent / "test" / "twins" / "s3"


def main():
    s3 = boto3.client("s3", endpoint_url=f"http://127.0.0.1:{sys.argv[1] if len(sys.argv) > 1 else 17070}",
                      aws_access_key_id="test", aws_secret_access_key="testtest", region_name="us-east-1",
                      # Why no retries and no checksums of its own: the first answer is what is compared
                      config=Config(retries={"max_attempts": 1}, s3={"addressing_style": "path"},
                                    request_checksum_calculation="when_required"))
    cases = [c for p in sorted(CASES.glob("cases*.json")) if not p.name.endswith(".recorded.json")
             for c in json.loads(p.read_text())]
    out = {}
    for n, case in enumerate(cases):
        # Why a new bucket per case and run: each starts empty and unversioned
        bucket = f"twin-{int(time.time())}-{n}"
        s3.create_bucket(Bucket=bucket)
        program = {"s3": s3, "BUCKET": bucket}
        exec((CASES / "steps.py").read_text().replace('"twin/', f'"{bucket}/'), program)
        text = json.dumps(case).replace('"twin/', f'"{bucket}/').replace('"Bucket": "twin"', f'"Bucket": "{bucket}"')
        out[case["name"]] = json.loads(json.dumps(program["run_case"](json.loads(text))).replace(bucket, "twin"))
    lines = ",\n".join(f"  {json.dumps(k)}: {json.dumps(v)}" for k, v in out.items())
    (CASES / "cases.recorded.json").write_text(f'{{"product": "versitygw 1.12.0", "cases": {{\n{lines}\n}}}}\n')
    print(len(out))


if __name__ == "__main__":
    main()
