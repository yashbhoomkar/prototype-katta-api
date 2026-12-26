#!/usr/bin/env python3
"""Records what a REAL MongoDB 8 answers to the cases of this folder (42-COMPONENT-ALGORITHMS.md section C).

Usage: python test/twins/mongodb/record.py   (needs Docker and `pip install pymongo` outside the repo)
Why a one-node replica set: transactions only exist there. CI compares with the saved files and needs no server.
"""

import datetime as _dt
import glob
import json
import os
import socket
import subprocess
import time

import bson
import pymongo

HERE = os.path.dirname(os.path.abspath(__file__))
IMAGE = "mongo:8"


def load_cases():
    files = sorted(f for f in glob.glob(os.path.join(HERE, "*.json")) if not f.endswith(".recorded.json"))
    return [(f, json.load(open(f))) for f in files]


def free_port():
    # Why asked from the system: a fixed port could belong to another session's server
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def run_case(client, number, case):
    db = client[f"case{number}"]
    # Why the reader's names: a case is the reader's own code
    env = {"db": db, "client": client, "c": db["items"], "other": db["other"], "ObjectId": bson.ObjectId,
           "datetime": _dt.datetime, "timedelta": _dt.timedelta, "ReturnDocument": pymongo.ReturnDocument}
    for name in ("InsertOne", "UpdateOne", "UpdateMany", "ReplaceOne", "DeleteOne", "DeleteMany"):
        env[name] = getattr(pymongo, name)
    for name in ("OperationFailure", "DuplicateKeyError", "PyMongoError", "BulkWriteError"):
        env[name] = getattr(pymongo.errors, name)
    exec(open(os.path.join(HERE, "plain.py")).read(), env)
    out = []
    for step in case["steps"]:
        if isinstance(step, dict) and "wait" in step:
            time.sleep(step["wait"] / 1000)
            continue
        try:
            if isinstance(step, dict):
                exec(step["do"], env)
                out.append("ok")
            else:
                out.append(env["plain"](eval(step, env)))
        except Exception as e:
            out.append(env["failure"](e))
    return out


def main():
    port, name = free_port(), f"twin-mongo-{os.getpid()}"
    subprocess.run(["docker", "run", "-d", "--rm", "--name", name, "-p", f"127.0.0.1:{port}:27017", IMAGE,
                    "--replSet", "rs0", "--bind_ip_all"], check=True, capture_output=True)
    try:
        client = pymongo.MongoClient(f"mongodb://127.0.0.1:{port}/?directConnection=true")
        for _ in range(100):
            try:
                client.admin.command("replSetInitiate", {"_id": "rs0", "members": [{"_id": 0, "host": "localhost:27017"}]})
                break
            except pymongo.errors.PyMongoError:
                time.sleep(0.3)
        while not client.admin.command("hello").get("isWritablePrimary"):
            time.sleep(0.2)
        version = "MongoDB " + client.server_info()["version"]
        number = 0
        for file, cases in load_cases():
            lines = []
            for case in cases:
                number += 1
                got = run_case(client, number, case)
                lines.append(f"    {json.dumps(case['name'])}: {json.dumps(got)}")
            # Why one line per case: a re-record then shows which case changed
            with open(file[:-5] + ".recorded.json", "w") as out:
                out.write('{\n  "version": %s,\n  "cases": {\n%s\n  }\n}\n' % (json.dumps(version), ",\n".join(lines)))
            print(f"{version}: {len(lines)} cases from {os.path.basename(file)}")
    finally:
        # Why only ours: by the name we gave it
        subprocess.run(["docker", "rm", "-f", name], capture_output=True)


main()
