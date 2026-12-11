"""Helpers shared by the agent providers (Claude Code, Codex, ...). Pure functions and constants only."""
import json, os, re
from datetime import datetime

VERSION = 6     # cache layout of the Claude entries and of the message events; a change makes them be read again
LIVE_S = 2 * 86400  # a transcript untouched for longer than this is not a running agent
SUMMARY_MAX = 60
# A message delivered by hc: the tag opens the text, possibly inside the wrapper Claude Code puts around long pastes.
HC_TAG = re.compile(r'^\s*(?:<pasted_content[^>]*>\s*)?<hc from="(t[0-9a-z]+)(?: ([^"]*))?"[^>]*>(.*?)(?:</hc>|$)', re.S)


def epoch_ms(iso):
    try:
        return int(datetime.fromisoformat(str(iso).replace("Z", "+00:00")).timestamp() * 1000)
    except Exception:
        return None


def hc_message(text, timestamp, line_id, sid):
    """The event of a message text that starts with an hc tag, or None. Only a short one-line summary is kept."""
    m = HC_TAG.match(text or "")
    ts = epoch_ms(timestamp)
    if not m or ts is None or not line_id:
        return None
    text = " ".join(m.group(3).split())
    summary = text if len(text) <= SUMMARY_MAX else text[: SUMMARY_MAX - 1].rstrip() + "…"
    return {"id": f"{sid}:{line_id}", "ts": ts, "from": m.group(1), "from_name": m.group(2) or None,
            "to": None, "to_session": sid, "kind": "send", "summary": summary}


def posix_path(p):
    # A Windows path (drive or wsl.localhost UNC form) as WSL sees it.
    u = p.replace("\\", "/")
    m = re.match(r"^//wsl[.$]localhost/[^/]+(/.*)$", u, re.I)
    if m:
        return m.group(1)
    m = re.match(r"^([A-Za-z]):/(.*)$", u)
    return f"/mnt/{m.group(1).lower()}/{m.group(2)}" if m else u


_json_memo = {}


def read_json(path):
    # One parse per file per run: ~/.claude.json is large and every session reads it.
    if path not in _json_memo:
        try:
            with open(path, encoding="utf-8") as f:
                o = json.load(f)
            _json_memo[path] = o if isinstance(o, dict) else {}
        except Exception:
            _json_memo[path] = {}
    return _json_memo[path]


def mcp_names(d):
    # A plugin's .mcp.json is either {"mcpServers": {...}} or the server map itself.
    m = d.get("mcpServers", d)
    return [k for k, v in m.items() if isinstance(v, dict)] if isinstance(m, dict) else []


def hook_keys(src, hooks):
    # settings and plugin hooks: {event: [{"matcher": ..., "hooks": [{"type": ..., "command": ...}]}]}; one key per handler.
    out = []
    if isinstance(hooks, dict):
        for ev, groups in hooks.items():
            for i, g in enumerate(groups if isinstance(groups, list) else []):
                for j, _ in enumerate(g.get("hooks", []) if isinstance(g, dict) else []):
                    out.append(f"{src}|{ev}|{i}|{j}")
    return out


def sibling_homes(roots, name, marker):
    """An agent's home that sits beside each Claude config folder (~/.codex beside ~/.claude), on either OS.

    `marker` is a sub-folder the home must have, so an empty or unrelated folder is skipped."""
    homes = []
    for root, _ in roots:
        h = os.path.join(os.path.dirname(root.rstrip("/")), name)
        if os.path.isdir(os.path.join(h, marker)) and h not in homes:
            homes.append(h)
    return homes
