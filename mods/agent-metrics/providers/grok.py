"""Grok Build provider (the CLI that was Cursor's, `grok`).

One folder per session: <grok home>/sessions/<url-encoded cwd>/<session id>/. Read-only, and never auth.json,
mcp_credentials.json or the conversation files (chat_history.jsonl). What is read:
  summary.json   id, cwd, created_at, generated_title, current_model_id
  updates.jsonl  turn_completed (usage of one turn, cost in ticks), tool_call, user_message_chunk (hc messages)
  signals.json   context tokens in use and the window; written once a turn has ended, so it can be missing
  config.toml    MCP servers and plugins; hooks/*.json
Grok counts `inputTokens` WITH the cached part, so the cached part is taken out (the panel's "input" is uncached).
Cost comes from the agent itself (costUsdTicks, 10^10 ticks to the dollar), not from a price table.
"""
import glob, json, os, sys, time
from datetime import datetime, timezone

from . import Provider
from .common import LIVE_S, epoch_ms, hc_message, hook_keys, read_json, sibling_homes

GROK_V = "grok1"   # cache layout of a Grok entry
TICKS_PER_USD = 1e10


def grok_zero():
    return {"v": GROK_V, "off": 0, "tot": [0, 0, 0, 0], "last": [0, 0, 0, 0], "by": {}, "last_by": {}, "ticks": 0,
            "turns": 0, "tools": 0, "tool": None, "ctx": 0, "base": 0, "hist": [], "window": None}


def grok_usage(u):
    """Grok usage as the Claude fields: input without the cached part, output, cache read, cache write."""
    i, cached = u.get("inputTokens", 0), u.get("cachedReadTokens", 0)
    return [max(0, i - cached), u.get("outputTokens", 0), cached, u.get("cacheCreationTokens", 0)]


def grok_tool(update):
    name = update.get("title") or "tool"
    raw = update.get("rawInput") if isinstance(update.get("rawInput"), dict) else {}
    target = raw.get("command") or raw.get("path") or raw.get("file_path") or raw.get("pattern") or ""
    return (name + " " + " ".join(str(target).split())[:40]).strip()


def _add(a, b):
    return [x + y for x, y in zip(a, b)]


def scan_grok(path, st, sid, events):
    if st.get("v") != GROK_V or os.path.getsize(path) < st["off"]:
        st.clear(); st.update(grok_zero())
    with open(path, "rb") as f:
        f.seek(st["off"])
        data = f.read()
    end = data.rfind(b"\n")
    if end < 0:
        return
    st["off"] += end + 1
    for line in data[: end + 1].split(b"\n"):
        if not line.strip():
            continue
        try:
            d = json.loads(line)
            p = d.get("params") or {}
            u = p.get("update") or {}
            kind = u.get("sessionUpdate")
        except Exception:
            continue
        if kind == "turn_completed" and isinstance(u.get("usage"), dict):
            usage = u["usage"]
            st["turns"] += 1
            st["last"] = grok_usage(usage)
            st["tot"] = _add(st["tot"], st["last"])
            st["ticks"] += usage.get("costUsdTicks", 0) or 0
            st["last_by"] = {}
            for model, mu in (usage.get("modelUsage") or {"grok": usage}).items():
                row = grok_usage(mu)
                st["by"][model] = _add(st["by"].get(model, [0, 0, 0, 0]), row)
                st["last_by"][model] = row
        elif kind == "tool_call":
            st["tools"] += 1
            st["tool"] = grok_tool(u)
        elif kind == "user_message_chunk" and events is not None and b"<hc from=" in line:
            content = u.get("content") or {}
            meta = p.get("_meta") or {}
            ms = meta.get("agentTimestampMs")
            iso = datetime.fromtimestamp(ms / 1000, timezone.utc).isoformat() if ms else None
            ev = hc_message(content.get("text") if isinstance(content, dict) else "", iso, meta.get("eventId"), sid)
            if ev:
                events.append(ev)


def grok_signals(folder, st):
    """Context in use and the window, from signals.json (absent until a turn has ended: then nothing is invented)."""
    sig = read_json(os.path.join(folder, "signals.json"))
    ctx = sig.get("contextTokensUsed")
    if isinstance(ctx, int) and ctx > 0:
        st["ctx"] = ctx
        st["base"] = st["base"] or ctx
        if not st["hist"] or st["hist"][-1] != ctx:
            st["hist"] = (st["hist"] + [ctx])[-24:]
    if sig.get("contextWindowTokens"):
        st["window"] = sig["contextWindowTokens"]


def grok_config(home):
    """Grok's configured MCP servers and plugins (config.toml) and hook handlers (hooks/*.json), named apart."""
    try:
        import tomllib
        with open(os.path.join(home, "config.toml"), "rb") as f:
            cfg = tomllib.load(f)
    except Exception:
        cfg = {}
    mcp = sorted("grok:" + k for k, v in (cfg.get("mcp_servers") or {}).items() if not isinstance(v, dict) or v.get("enabled", True))
    plugins = sorted("grok:" + k for k, v in (cfg.get("plugins") or {}).items() if not isinstance(v, dict) or v.get("enabled", True))
    hooks = []
    for p in sorted(glob.glob(os.path.join(home, "hooks", "*.json"))):
        hooks += hook_keys("grok:" + os.path.basename(p), read_json(p).get("hooks"))
    return {"mcp": mcp, "hooks": sorted(set(hooks)), "plugins": plugins}


def grok_homes(roots):
    homes = sibling_homes(roots, ".grok", "sessions")
    env = os.environ.get("GROK_HOME")
    if env and os.path.isdir(os.path.join(env, "sessions")) and env not in homes:
        homes.append(env)
    return homes


def grok_folders(home):
    """Session folders whose summary.json changed lately: sessions/<cwd>/<id>/."""
    now, out = time.time(), []
    for summary in glob.glob(os.path.join(home, "sessions", "*", "*", "summary.json")):
        try:
            if now - os.path.getmtime(summary) <= LIVE_S:
                out.append(os.path.dirname(summary))
        except OSError:
            pass
    return sorted(out)


class GrokProvider(Provider):
    name = "grok"

    def sessions(self, roots, cache, found):
        out = []
        for home in grok_homes(roots):
            config = None
            for folder in grok_folders(home):
                summary = read_json(os.path.join(folder, "summary.json"))
                info = summary.get("info") or {}
                sid = info.get("id") or os.path.basename(folder)
                updates = os.path.join(folder, "updates.jsonl")
                key = "grok:" + sid
                st = cache.setdefault(key, grok_zero())
                try:
                    if os.path.exists(updates):
                        scan_grok(updates, st, sid, found)
                    grok_signals(folder, st)
                    mtime = int(max(os.path.getmtime(updates) if os.path.exists(updates) else 0,
                                    os.path.getmtime(os.path.join(folder, "summary.json"))) * 1000)
                except Exception as e:
                    print(f"scan {folder}: {e}", file=sys.stderr)
                    continue
                if config is None:
                    config = grok_config(home)
                tot, last = st["tot"], st["last"]
                model = summary.get("current_model_id") or "grok"
                by = st["by"] or {model: list(tot)}
                out.append({"agent": "grok", "cache_key": key, "pid": None, "session": sid, "cwd": info.get("cwd"),
                            "started": epoch_ms(summary.get("created_at")), "mtime": mtime,
                            "account": {"kind": "plan", "label": "GROK BUILD", "email": None, "org": "XAI"},
                            "in": tot[0], "out": tot[1], "cache_read": tot[2], "cache_write": tot[3],
                            "turn": {"in": last[0], "out": last[1], "cr": last[2], "cw": last[3], "by": st["last_by"] or {model: last}},
                            "turns": st["turns"], "tools": st["tools"], "model": model, "ctx": st["ctx"], "base": st["base"],
                            "hist": st["hist"], "tool": st["tool"], "by_model": by, "window": st["window"],
                            "cost_usd": st["ticks"] / TICKS_PER_USD if st["turns"] else None,
                            "title": summary.get("generated_title") or summary.get("session_summary") or None,
                            "config": config})
        return out


PROVIDER = GrokProvider()
