#!/usr/bin/env python3
"""Account quota for the Metrics QUOTA block. Prints one JSON object:

  {"at": ms, "providers": [{"id", "name", "as_of": ms|null, "error": str|null,
                            "windows": [{"group", "name", "used": 0-100|null, "resets": ms|null, "off": bool}]}]}

  claude       the last rate_limits Claude Code gave its status line (claude_statusline.py saves them)
  antigravity  `agy usage --json` (per model group: weekly and 5-hour limits, as % remaining)
Read-only, no credentials. Codex's plan comes with its sessions (collect.py), not from here.
"""
import json, os, shutil, subprocess, sys, time
from datetime import datetime

HERDR = os.environ.get("HERDR_APP_HOME") or os.path.join(os.path.expanduser("~"), ".config", "herdr-app")
CLAUDE_FILE = os.path.join(HERDR, "data", "agent-metrics", "claude-quota.json")
NAMES = {"five_hour": "5H", "seven_day": "7D", "seven_day_opus": "7D OPUS", "seven_day_sonnet": "7D SONNET"}


def to_ms(v):
    """Epoch seconds or ms, or an ISO time, as epoch ms; None when unknown."""
    if isinstance(v, (int, float)):
        return int(v if v > 1e12 else v * 1000)
    if isinstance(v, str) and v.strip():
        try:
            return int(datetime.fromisoformat(v.strip().replace("Z", "+00:00")).timestamp() * 1000)
        except ValueError:
            return None
    return None


def claude():
    p = {"id": "claude", "name": "CLAUDE", "as_of": None, "error": None, "windows": []}
    try:
        with open(CLAUDE_FILE) as f:
            d = json.load(f)
    except FileNotFoundError:
        p["error"] = "no data yet: shows after a Claude Code reply (status line)"
        return p
    except (OSError, ValueError) as e:
        p["error"] = f"unreadable: {e}"
        return p
    p["as_of"] = d.get("at")
    limits = d.get("rate_limits") or {}
    for key, w in limits.items():
        if not isinstance(w, dict):
            continue
        used = w.get("used_percentage", w.get("utilization"))
        p["windows"].append({"group": "", "name": NAMES.get(key, key.replace("_", " ").upper()),
                             "used": float(used) if isinstance(used, (int, float)) else None,
                             "resets": to_ms(w.get("resets_at")), "off": False})
    order = list(NAMES)
    p["windows"].sort(key=lambda w: next((i for i, k in enumerate(order) if NAMES[k] == w["name"]), 99))
    return p


def antigravity():
    p = {"id": "antigravity", "name": "ANTIGRAVITY", "as_of": None, "error": None, "windows": []}
    agy = shutil.which("agy")
    if not agy:
        return None
    try:
        r = subprocess.run([agy, "usage", "--json"], capture_output=True, text=True, timeout=25)
        d = json.loads(r.stdout)
    except subprocess.TimeoutExpired:
        p["error"] = "agy usage timed out"
        return p
    except (OSError, ValueError) as e:
        p["error"] = f"agy usage failed: {e}"
        return p
    if d.get("status") != "SUCCESS":
        p["error"] = str(d.get("error") or d.get("status") or "agy usage failed")
        return p
    p["as_of"] = int(time.time() * 1000)
    for line in str(d.get("response") or "").splitlines():
        cols = line.split("\t")
        if len(cols) < 3:
            continue
        group, label, value = cols[0].strip(), cols[1].strip(), cols[2].strip()
        name = "5H" if "five" in label.lower() else "WEEK" if "week" in label.lower() else label.upper()
        off = value.lower() == "disabled"
        used = None
        if value.endswith("%"):
            try:
                used = 100.0 - float(value[:-1])  # agy reports what is left
            except ValueError:
                pass
        p["windows"].append({"group": group.replace(" models", "").replace(" Models", "").replace(" and ", "+").upper(), "name": name,
                             "used": used, "resets": to_ms(cols[3]) if len(cols) > 3 else None, "off": off})
    return p


def main():
    out = []
    for f in (claude, antigravity):
        try:
            p = f()
        except Exception as e:  # one source failing must not hide the other
            p = {"id": f.__name__, "name": f.__name__.upper(), "as_of": None, "error": str(e), "windows": []}
        if p:
            out.append(p)
    print(json.dumps({"at": int(time.time() * 1000), "providers": out}))


if __name__ == "__main__":
    main()
