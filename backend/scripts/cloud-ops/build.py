"""Makes backend/judge2/lld/cloud/ops/<provider>.json and SUMMARY.md from the providers' own Python packages.

Run:  python3 backend/scripts/cloud-ops/build.py
WHY a script: the lists must be regenerable when a provider adds operations; nobody types them by hand.
It installs the pinned packages (requirements.txt) in a venv outside the repo and runs itself inside it.
No cloud call is made: botocore models are local files and clients are only built, with a dummy credential, to be read.
"""
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
BACKEND = os.path.dirname(os.path.dirname(HERE))
# WHY outside the repo: half a gigabyte of vendor packages must never be committed; CLOUD_OPS_VENV overrides it
VENV = os.environ.get('CLOUD_OPS_VENV', os.path.join(tempfile.gettempdir(), 'katta-cloud-ops-venv'))


def ensure_venv():
    """WHY: the pinned versions, not whatever the machine has, decide what the lists say."""
    python = os.path.join(VENV, 'bin', 'python')
    if os.path.realpath(sys.prefix) == os.path.realpath(VENV):
        return
    if not os.path.exists(python):
        subprocess.run([sys.executable, '-m', 'venv', VENV], check=True)
    subprocess.run([python, '-m', 'pip', 'install', '-q', '-r', os.path.join(HERE, 'requirements.txt')], check=True) \
        if subprocess.run([python, '-m', 'pip', '--version'], capture_output=True).returncode == 0 else \
        subprocess.run(['uv', 'pip', 'install', '-q', '-p', python, '-r', os.path.join(HERE, 'requirements.txt')], check=True)
    # WHY -B: no __pycache__ in the repo
    os.execv(python, [python, '-B', os.path.abspath(__file__)])


def main():
    """WHY one place: read the sidebar, list each service, write the files, print counts only."""
    ensure_venv()
    sys.path.insert(0, HERE)
    import warnings
    warnings.filterwarnings('ignore')  # WHY: SDK deprecation chatter would drown the counts
    import render
    render.run(os.path.join(BACKEND, '..', 'content', 'components.json'),
               os.path.join(BACKEND, 'judge2', 'lld', 'cloud', 'ops'))


if __name__ == '__main__':
    main()
