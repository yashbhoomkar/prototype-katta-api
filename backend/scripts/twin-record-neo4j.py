#!/usr/bin/env python3
"""Records what a REAL Neo4j answers to the cases of test/twins/neo4j (42-COMPONENT-ALGORITHMS.md section C).

Usage: python scripts/twin-record-neo4j.py [port]   (needs the neo4j package, outside the repo, and a local server:
docker run -d -p 127.0.0.1:17687:7687 -e NEO4J_AUTH=none neo4j:5)
Why a Python recorder: it uses the very driver ours copies. Why only 127.0.0.1: the brief forbids any cloud account.
"""

import json
import pathlib
import sys

import neo4j
from neo4j.graph import Node, Relationship

CASES = pathlib.Path(__file__).resolve().parent.parent / "test" / "twins" / "neo4j"


def main():
    # Why warnings are off: the driver warns about labels a case has not created yet
    driver = neo4j.GraphDatabase.driver(f"bolt://127.0.0.1:{sys.argv[1] if len(sys.argv) > 1 else 17687}",
                                        notifications_min_severity="OFF")
    version = driver.get_server_info().agent
    program = {"g": driver, "Node": Node, "Relationship": Relationship}
    exec((CASES / "steps.py").read_text(), program)
    for path in sorted(CASES.glob("*.json")):
        if path.name.endswith(".recorded.json"):
            continue
        out = {}
        for case in json.loads(path.read_text()):
            # Why the data and every constraint are dropped first: each case starts from an empty database
            driver.execute_query("MATCH (n) DETACH DELETE n")
            for record in driver.execute_query("SHOW CONSTRAINTS YIELD name")[0]:
                driver.execute_query(f"DROP CONSTRAINT {record['name']}")
            for label, prop in case["constraints"]:
                driver.execute_query(f"CREATE CONSTRAINT FOR (n:{label}) REQUIRE n.{prop} IS UNIQUE")
            out[case["name"]] = program["run_case"](case)
        lines = ",\n".join(f"  {json.dumps(k)}: {json.dumps(v, ensure_ascii=False)}" for k, v in out.items())
        path.with_suffix(".recorded.json").write_text(f'{{"product": "{version}", "cases": {{\n{lines}\n}}}}\n')
        print(path.name, len(out))


if __name__ == "__main__":
    main()
