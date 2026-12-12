#!/usr/bin/env python3
"""Lists the repositories agents work in, for the Git tree's menu, as JSON.

  repos.py [folder ...]     the folders open agents are in

Two sources: those folders, and the `git commit` commands in Claude Code's session logs of the
last DAYS days (an agent often commits outside the folder it was started in). Only the
folder and time of each commit command are used; nothing from the logs is printed or kept.
"""
import datetime
import glob
import json
import os
import re
import subprocess
import sys
import time

DAYS = 14
MAX_REPOS = 20
PATH = r"""("[^"\n]+"|'[^'\n]+'|[^\s;&|()]+)"""
START = r"(?:^|[;&|(\n])\s*"
# In order through a command: a change of folder, or a commit (maybe with `git -C folder`).
STEP = re.compile(START + r"(?:cd\s+(?:--\s+)?" + PATH + r"|git\b((?:\s+-[cC]\s+(?:\"[^\"\n]*\"|'[^'\n]*'|[^\s\"'])+|\s+--?[\w=.-]+)*)\s+commit\b)")
DASH_C = re.compile(r"\s-C\s+" + PATH)


def resolve(raw, base):
    path = raw.strip("\"'")
    path = os.path.expanduser(re.sub(r"\$\{?HOME\}?", lambda _: os.path.expanduser("~"), path))
    return None if "$" in path or "`" in path else os.path.normpath(os.path.join(base, path))


def commit_folders(command, cwd):
    here = cwd
    for step in STEP.finditer(command):
        if step.group(1):
            here = resolve(step.group(1), here or cwd)
            continue
        other = DASH_C.search(step.group(2) or "")
        folder = resolve(other.group(1), here or cwd) if other else here
        if folder:
            yield folder


def stamp(text):
    try:
        return datetime.datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp()
    except (AttributeError, ValueError):
        return 0


def from_logs(since):
    found = {}
    root = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude")
    for log in glob.glob(os.path.join(root, "projects", "**", "*.jsonl"), recursive=True):
        try:
            if os.path.getmtime(log) < since:
                continue
            with open(log, "rb") as lines:
                for line in lines:
                    if b"commit" not in line or b'"tool_use"' not in line:
                        continue
                    entry = json.loads(line)
                    when = stamp(entry.get("timestamp"))
                    content = (entry.get("message") or {}).get("content")
                    if when < since or not isinstance(content, list):
                        continue
                    for part in content:
                        if not isinstance(part, dict) or part.get("type") != "tool_use":
                            continue
                        command = (part.get("input") or {}).get("command")
                        if isinstance(command, str):
                            for folder in commit_folders(command, entry.get("cwd") or "/"):
                                found[folder] = max(found.get(folder, 0), when)
        except (OSError, ValueError, AttributeError):
            continue
    return found


def git(folder, *args):
    try:
        run = subprocess.run(["git", "--no-optional-locks", "-C", folder, *args], capture_output=True, text=True, timeout=5)
        return run.stdout.strip() if run.returncode == 0 else None
    except (OSError, subprocess.TimeoutExpired):
        return None


def main():
    folders = from_logs(time.time() - DAYS * 86400)
    open_now = [os.path.normpath(f) for f in sys.argv[1:] if f]
    repos = {}
    for folder in {*folders, *open_now}:
        if not os.path.isdir(folder):
            continue
        top = git(folder, "rev-parse", "--show-toplevel")
        # Clones in the temporary folder are an agent's scratch work.
        if not top or top.startswith("/tmp/"):
            continue
        repo = repos.setdefault(top, {"path": top, "agent": 0, "open": False})
        repo["agent"] = max(repo["agent"], folders.get(folder, 0))
        repo["open"] = repo["open"] or folder in open_now
    out = sorted(repos.values(), key=lambda r: (r["agent"], r["open"]), reverse=True)[:MAX_REPOS]
    for repo in out:
        repo["branch"] = git(repo["path"], "branch", "--show-current") or "detached"
        repo["time"] = int(git(repo["path"], "log", "-1", "--format=%ct") or 0) * 1000
        repo["dirty"] = len((git(repo["path"], "status", "--porcelain") or "").splitlines())
        repo["agent"] = int(repo["agent"] * 1000)
    print(json.dumps(out))


if __name__ == "__main__":
    main()
