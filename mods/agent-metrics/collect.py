#!/usr/bin/env python3
"""Usage collector for the agent-metrics Herdr mod.

Runs inside WSL. Prints one JSON object: one entry per live agent session, read by one provider per agent
(providers/claude.py, providers/codex.py; see providers/__init__.py to add one). Read-only on the agents'
files; keeps its own offsets in ~/.cache/herdr-metrics.json.

It also reports messages between agents for the Flow tab: every `hc send` reaches an agent as a user line
starting with <hc from="tN">, so the receiver's transcript says who sent what and when. The last FLOW_KEEP
of them come out as "events"; `--since <cursor>` keeps only the ones after an earlier run's "cursor".

Usage: collect.py [--since <cursor>] [extra ~/.claude roots...]
"""
import json, os, sys, time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # the providers/ folder next to this file, also under python -I
from providers import all_providers
from providers.common import VERSION
from providers.claude import CLAUDE

HOME = os.path.expanduser("~")
# HERDR_METRICS_CACHE: another cache file, so a test run does not move the live panel's offsets
CACHE = os.environ.get("HERDR_METRICS_CACHE") or os.path.join(HOME, ".cache", "herdr-metrics.json")
FLOW = "_flow"  # cache key of the message events (never a session id)
FLOW_KEEP = 50  # events kept and printed


def load_cache():
    try:
        with open(CACHE) as f:
            return json.load(f)
    except Exception:
        return {}


def save_cache(c):
    os.makedirs(os.path.dirname(CACHE), exist_ok=True)
    tmp = CACHE + ".tmp"
    with open(tmp, "w") as f:
        json.dump(c, f)
    os.replace(tmp, CACHE)


def parse_args(argv):
    """(since, extra roots). An unknown or missing cursor counts as none: every kept event is printed."""
    since, rest, i = 0, [], 0
    while i < len(argv):
        if argv[i] == "--since":
            try:
                since = int(argv[i + 1])
            except (IndexError, ValueError):
                since = 0
            i += 2
            continue
        rest.append(argv[i])
        i += 1
    return since, rest


def add_events(flow, found):
    """New events get the next sequence numbers, oldest first; ones already kept (a transcript read again) are skipped."""
    known = {e["id"] for e in flow["events"]}
    for ev in sorted(found, key=lambda e: e["ts"]):
        if ev["id"] in known:
            continue
        flow["seq"] += 1
        ev["seq"] = flow["seq"]
        flow["events"].append(ev)
        known.add(ev["id"])
    flow["events"] = sorted(flow["events"], key=lambda e: (e["ts"], e["seq"]))[-FLOW_KEEP:]


def main():
    cache = load_cache()
    flow = cache.pop(FLOW, None)
    if not isinstance(flow, dict) or flow.get("v") != VERSION:
        # keep counting from the old cursor, so a reader's --since never points past the new events
        flow = {"v": VERSION, "seq": flow.get("seq", 0) if isinstance(flow, dict) else 0, "events": []}
    found = []
    out = []
    since, extra = parse_args(sys.argv[1:])
    # Native root (this WSL's ~/.claude) plus any extra roots given as arguments
    # (e.g. /mnt/c/Users/<you>/.claude for Claude Code running on Windows).
    roots = [(CLAUDE, True)] + [(r, False) for r in extra if os.path.isdir(r)]
    for provider in all_providers():
        try:
            out += provider.sessions(roots, cache, found)
        except Exception as e:  # one agent's failure must not hide the others
            print(f"{provider.name}: {e}", file=sys.stderr)
    # forget sessions that are gone
    live = {o.get("cache_key") or o["session"] for o in out}
    for k in list(cache):
        if k not in live:
            del cache[k]
    add_events(flow, found)
    cache[FLOW] = flow
    save_cache(cache)
    events = [e for e in flow["events"] if e["seq"] > since]
    print(json.dumps({"now": int(time.time() * 1000), "sessions": out, "events": events, "cursor": str(flow["seq"])}))


if __name__ == "__main__":
    main()
