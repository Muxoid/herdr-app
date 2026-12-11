#!/usr/bin/env python3
"""Reads the newest Antigravity /swarm board for the Swarm tab and prints it as one JSON object.

A swarm lives in <brain>/<conversation>/.system_generated/swarm/: swarm.json (id, created_at),
members.json (title, members{name: phase, role, model, added_by, wake_mode, killed...}),
plan.json (goal, tasks{name: line}, threads[{id, title, goal, tasks[]}]) and board.jsonl (one post per line:
seq, agent, text, time, kind). Read-only: this never writes anything.

Usage: swarm_read.py <home> [posts_max]
Prints {"ok": true, "swarm": null} when there is no swarm, {"ok": false, "error": ...} on failure.
"""
import glob
import json
import os
import sys

TEXT_MAX = 1200  # characters of a post kept for the tab


def load(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def newest_mtime(folder):
    best = 0.0
    for name in os.listdir(folder):
        try:
            best = max(best, os.path.getmtime(os.path.join(folder, name)))
        except OSError:
            pass
    return best


def main():
    home = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser("~")
    posts_max = int(sys.argv[2]) if len(sys.argv) > 2 else 60
    roots = [os.path.join(home, ".gemini", d, "brain") for d in ("antigravity-cli", "antigravity")]
    dirs = [d for r in roots for d in glob.glob(os.path.join(r, "*", ".system_generated", "swarm"))]
    dirs = [d for d in dirs if os.path.exists(os.path.join(d, "board.jsonl")) or os.path.exists(os.path.join(d, "members.json"))]
    if not dirs:
        print(json.dumps({"ok": True, "swarm": None, "count": 0}))
        return
    dated = sorted(((newest_mtime(d), d) for d in dirs), reverse=True)
    mtime, folder = dated[0]
    posts = []
    try:
        with open(os.path.join(folder, "board.jsonl"), encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    p = json.loads(line)
                except ValueError:
                    continue
                text = str(p.get("text") or "")
                posts.append({
                    "seq": p.get("seq"), "agent": p.get("agent"), "kind": p.get("kind"), "time": p.get("time"),
                    "text": text[:TEXT_MAX], "cut": len(text) > TEXT_MAX,
                })
    except OSError:
        pass
    members = load(os.path.join(folder, "members.json"), {})
    plan = load(os.path.join(folder, "plan.json"), {})
    meta = load(os.path.join(folder, "swarm.json"), {})
    slim = {}
    for name, m in (members.get("members") or {}).items():
        slim[name] = {k: m.get(k) for k in ("role", "phase", "wake_mode", "model", "desired_model", "applied_model", "added_by", "killed", "last_read_seq", "workspace_mode")}
    print(json.dumps({
        "ok": True,
        "count": len(dirs),
        "swarm": {
            "id": meta.get("swarm_id") or os.path.basename(os.path.dirname(os.path.dirname(folder))),
            "folder": folder,
            "created": meta.get("created_at"),
            "mtime": int(mtime * 1000),
            "title": members.get("title") or (plan.get("goal") or {}).get("title"),
            "goal": plan.get("goal") or {},
            "tasks": plan.get("tasks") or {},
            "threads": plan.get("threads") or [],
            "members": slim,
            "total": len(posts),
            "posts": posts[-posts_max:],
        },
    }))


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # the tab shows the error instead of going blank
        print(json.dumps({"ok": False, "error": f"{type(e).__name__}: {e}"}))
