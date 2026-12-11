#!/usr/bin/env python3
"""Claude Code status line that also saves the account's quota for the Metrics QUOTA block.

Claude Code runs this after each assistant message and pipes it the session as JSON. When that JSON has
`rate_limits` (five_hour / seven_day: used_percentage, resets_at), they are saved to
<herdr home>/data/agent-metrics/claude-quota.json. Prints one short line for Claude Code's own status line.
Never reads credentials and never calls the network.

Setup (~/.claude/settings.json):
  "statusLine": { "type": "command", "command": "python3 ~/.config/herdr-app/mods/agent-metrics/claude_statusline.py" }
"""
import json, os, sys, time

HERDR = os.environ.get("HERDR_APP_HOME") or os.path.join(os.path.expanduser("~"), ".config", "herdr-app")
OUT = os.path.join(HERDR, "data", "agent-metrics", "claude-quota.json")
WINDOWS = (("five_hour", "5h"), ("seven_day", "7d"))


def save(limits, d):
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    tmp = OUT + ".tmp"
    with open(tmp, "w") as f:
        json.dump({"at": int(time.time() * 1000), "session": d.get("session_id"), "rate_limits": limits}, f)
    os.replace(tmp, OUT)


def main():
    try:
        d = json.load(sys.stdin)
    except ValueError:
        d = {}
    limits = d.get("rate_limits")
    parts = []
    model = (d.get("model") or {}).get("display_name")
    if model:
        parts.append(model)
    if isinstance(limits, dict) and limits:
        try:
            save(limits, d)
        except OSError:
            pass
        for key, short in WINDOWS:
            used = (limits.get(key) or {}).get("used_percentage")
            if isinstance(used, (int, float)):
                parts.append(f"{short} {round(used)}%")
    print(" · ".join(parts))


if __name__ == "__main__":
    main()
