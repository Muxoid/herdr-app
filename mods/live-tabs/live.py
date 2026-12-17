import json
import os
from pathlib import Path
import subprocess
import sys

state = Path(os.getenv("XDG_STATE_HOME") or Path.home() / ".local/state")
records = json.loads((state / "herdr-core/default/terminals.json").read_bytes())
wanted = set(sys.argv[1:])
locations = {}
branches = {}
for t in records["terminals"].values():
    addr = t["address"]
    if addr not in wanted or t["state"] != "live":
        continue
    path = t.get("last_cwd")
    if not path or path == t["cwd"] or not os.path.isdir(path):
        continue
    if path not in branches:
        result = subprocess.run(["git", "-C", path, "branch", "--show-current"],
                                capture_output=True, text=True, timeout=2)
        branches[path] = result.stdout.strip() or None
    locations[addr] = dict(original=t["cwd"], cwd=path, branch=branches[path])
print(json.dumps(locations))
