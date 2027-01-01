"""python3 only-words.py <base commit> <file> ...: exit 0 when each file is a problem's description in which only words for the reader changed.

Why: a sentence can't change what a judge does, but the full check of both judges took about 45 minutes for it. Fields, types, limits, status codes,
error codes, examples, targets and traffic are read by the judges: a change of one of them still runs everything.
"""
import re
import subprocess
import sys

import yaml

PROBLEM = re.compile(r"content/problems2/[a-z0-9-]+/problem\.yaml")
# only shown to the reader; `version` says that the text is a new one
WORDS = {"story", "description", "when", "rules", "note", "work_per_request", "version"}


def bare(value, inside=""):
    """The same without the words. Under `fields` and `path_params` the keys are names of the API, where "description" or "note" is a field."""
    if isinstance(value, dict):
        names = inside in ("fields", "path_params", "query", "body", "path")
        return {key: bare(one, "" if names else key) for key, one in value.items() if names or key not in WORDS}
    if isinstance(value, list):
        return [bare(one) for one in value]
    return value


def main(base, files):
    """Whether all of them changed in words only; a new, deleted or other file does not count as that."""
    for name in files:
        if not PROBLEM.fullmatch(name):
            return False
        old = subprocess.run(["git", "show", f"{base}:{name}"], capture_output=True, text=True)
        try:
            with open(name, encoding="utf-8") as new:
                if old.returncode or bare(yaml.safe_load(old.stdout)) != bare(yaml.safe_load(new)):
                    return False
        except (OSError, yaml.YAMLError):
            return False
    return bool(files)


if __name__ == "__main__":
    sys.exit(0 if main(sys.argv[1], sys.argv[2:]) else 1)
