# The real side: the handler of each case in AWS's own Lambda runtime image (its Runtime Interface Emulator) on
# 127.0.0.1. One container per case, so every case starts cold.
import json
import os
import pathlib
import subprocess
import tempfile
import time
import urllib.request

PRODUCT = "AWS Lambda Python 3.13 runtime image (amazon/aws-lambda-python:3.13, Runtime Interface Emulator)"
NAME, PORT = "b4-lambda", 19001


def setup(n, case):
    folder = pathlib.Path(tempfile.mkdtemp())
    os.chmod(folder, 0o755)
    (folder / "fn.py").write_text(case["code"])
    subprocess.run(["docker", "rm", "-f", NAME], capture_output=True)
    subprocess.run(["docker", "run", "-d", "--name", NAME, "-p", f"127.0.0.1:{PORT}:8080", "-v", f"{folder}:/var/task:ro",
                    # Why from the case: the deadline is what a timeout case is about
                    "-e", f"AWS_LAMBDA_FUNCTION_TIMEOUT={case.get('timeout', 300)}",
                    "amazon/aws-lambda-python:3.13", "fn.lambda_handler"], check=True, capture_output=True)
    time.sleep(1.5)

    def invoke(event):
        url = f"http://127.0.0.1:{PORT}/2015-03-31/functions/function/invocations"
        with urllib.request.urlopen(url, data=json.dumps(event).encode(), timeout=20) as reply:
            body = reply.read()
        # Why: the emulator says a timeout as plain text; the service answers it as a function error
        if body.startswith(b"Task timed out"):
            return {"errorType": "Sandbox.Timedout", "errorMessage": "Task timed out"}
        return json.loads(body)

    space = dict(globals())
    space["invoke"] = invoke
    return space
