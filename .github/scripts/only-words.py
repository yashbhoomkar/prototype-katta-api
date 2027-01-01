"""python3 only-words.py <base commit> <file> ...: exit 0 when each file is a problem's description in which only words for the reader changed.

Why: the full check of both judges takes about 45 minutes, too long for a better sentence. Fields, types, limits, status codes, error codes,
examples, targets and traffic are read by the judges: a change of one of them still runs everything. The LLD judge also makes tests from some
sentences, so CI asks backend/scripts/same-judging.js after this one.
"""
import re
import subprocess
import sys

import yaml

PROBLEM = re.compile(r"content/problems2/[a-z0-9-]+/problem\.yaml")
# only shown to the reader; `version` says that the text is a new one
WORDS = {"story", "description", "when", "rules", "note", "work_per_request", "version"}


def bare(value, names=False):
    """The same without the words. `names`: the keys here are names of the API, where "description" or "note" is a field.
    An example is data all the way down (any key in it may be one of those words), so all of it is kept."""
    if isinstance(value, dict):
        return {key: one if not names and key == "examples" else bare(one, not names and key in ("fields", "path_params", "query"))
                for key, one in value.items() if names or key not in WORDS}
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
