"""Google Antigravity CLI provider (`agy`).

Home: <home>/.gemini/antigravity-cli/. Read-only, and never the OAuth token, the per-conversation SQLite
(conversations/*.db, binary) or the step outputs. What is read:
  conversation_summaries.db   one row per conversation: title, workspace_uris (the folder), last_modified_time,
                              parent_conversation_id (a sub-agent's conversation has one)
  brain/<id>/.system_generated/logs/transcript_full.jsonl
                              one JSON per step. PLANNER_RESPONSE steps carry model, input_tokens,
                              cache_read_tokens (apart from input_tokens), output_tokens and tool_calls;
                              USER_INPUT steps are the prompts (hc messages arrive there).
Antigravity publishes no price and no context window, so neither is shown (no cost, no CTX limit invented).
"""
import glob, json, os, re, sqlite3, sys, time
from urllib.parse import unquote, urlparse

from . import Provider
from .common import LIVE_S, epoch_ms, hc_message, sibling_homes

AGY_V = "agy1"  # cache layout of an Antigravity entry
TARGET_KEYS = ("CommandLine", "Path", "AbsolutePath", "TargetFile", "Query", "SearchPath", "Url", "toolSummary")


def agy_zero():
    return {"v": AGY_V, "off": 0, "started": None, "model": None, "tot": [0, 0, 0, 0], "snap": [0, 0, 0, 0],
            "by": {}, "turns": 0, "tools": 0, "tool": None, "ctx": 0, "base": 0, "hist": []}


def agy_tool(call):
    args = call.get("args") if isinstance(call.get("args"), dict) else {}
    target = next((str(args[k]) for k in TARGET_KEYS if args.get(k)), "")
    return ((call.get("name") or "tool") + " " + " ".join(target.split())[:40]).strip()


def scan_agy(path, st, sid, events):
    if st.get("v") != AGY_V or os.path.getsize(path) < st["off"]:
        st.clear(); st.update(agy_zero())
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
        except Exception:
            continue
        if not isinstance(d, dict):
            continue
        st["started"] = st["started"] or epoch_ms(d.get("created_at"))
        typ = d.get("type")
        if typ == "USER_INPUT":
            st["turns"] += 1
            st["snap"] = list(st["tot"])
            if events is not None and b"<hc from=" in line:
                text = d.get("content") if isinstance(d.get("content"), str) else ""
                # Antigravity wraps the prompt: <USER_REQUEST> then the <hc from=...> tag; the tag must open the text
                text = text.replace("<USER_REQUEST>", "", 1).lstrip() if text.lstrip().startswith("<USER_REQUEST>") else text
                ev = hc_message(text, d.get("created_at"), f"s{d.get('step_index')}", sid)  # step 0 is a valid id: keep it truthy
                if ev:
                    events.append(ev)
        elif typ == "PLANNER_RESPONSE" and "input_tokens" in d:
            row = [d.get("input_tokens") or 0, d.get("output_tokens") or 0, d.get("cache_read_tokens") or 0, 0]
            st["tot"] = [a + b for a, b in zip(st["tot"], row)]
            model = d.get("model") or st["model"] or "antigravity"
            st["model"] = model
            st["by"][model] = [a + b for a, b in zip(st["by"].get(model, [0, 0, 0, 0]), row)]
            st["ctx"] = row[0] + row[2]
            st["base"] = st["base"] or st["ctx"]
            st["hist"] = (st["hist"] + [st["ctx"]])[-24:]
            for call in d.get("tool_calls") or []:
                if isinstance(call, dict):
                    st["tools"] += 1
                    st["tool"] = agy_tool(call)


def agy_folder(uris):
    """The first workspace folder of a summary row (a JSON list of file:// URIs) as a plain path."""
    try:
        uri = (json.loads(uris) or [None])[0]
    except Exception:
        return None
    if not uri:
        return None
    path = unquote(urlparse(uri).path)
    return path[1:] if re.match(r"^/[A-Za-z]:/", path) else path


def agy_rows(home):
    """Top-level conversations changed lately: [(id, title, folder, mtime_ms)]. Sub-agent conversations are left out:
    they share the folder of the conversation that started them and would pair with its terminal."""
    out = []
    try:
        con = sqlite3.connect("file:" + os.path.join(home, "conversation_summaries.db").replace("\\", "/") + "?mode=ro", uri=True)
        try:
            for cid, title, uris, modified, parent in con.execute(
                    "select conversation_id, title, workspace_uris, last_modified_time, parent_conversation_id from conversation_summaries"):
                mtime = epoch_ms(str(modified).replace(" ", "T"))
                if parent or mtime is None or time.time() - mtime / 1000 > LIVE_S:
                    continue
                out.append((cid, title or None, agy_folder(uris), mtime))
        finally:
            con.close()
    except Exception as e:
        print(f"antigravity summaries: {e}", file=sys.stderr)
    return out


class AntigravityProvider(Provider):
    name = "antigravity"

    def sessions(self, roots, cache, found):
        out = []
        for gemini in sibling_homes(roots, ".gemini", "antigravity-cli"):
            home = os.path.join(gemini, "antigravity-cli")
            for sid, title, cwd, mtime in agy_rows(home):
                path = os.path.join(home, "brain", sid, ".system_generated", "logs", "transcript_full.jsonl")
                if not os.path.exists(path):
                    continue
                key = "agy:" + sid
                st = cache.setdefault(key, agy_zero())
                try:
                    scan_agy(path, st, sid, found)
                    mtime = max(mtime, int(os.path.getmtime(path) * 1000))
                except Exception as e:
                    print(f"scan {path}: {e}", file=sys.stderr)
                    continue
                tot, snap = st["tot"], st["snap"]
                turn = [a - b for a, b in zip(tot, snap)]
                model = st["model"] or "antigravity"
                out.append({"agent": "antigravity", "cache_key": key, "pid": None, "session": sid, "cwd": cwd, "started": st["started"], "mtime": mtime,
                            "account": {"kind": "plan", "label": "ANTIGRAVITY", "email": None, "org": "GOOGLE"},
                            "in": tot[0], "out": tot[1], "cache_read": tot[2], "cache_write": 0,
                            "turn": {"in": turn[0], "out": turn[1], "cr": turn[2], "cw": 0, "by": {model: turn}},
                            "turns": st["turns"], "tools": st["tools"], "model": st["model"], "ctx": st["ctx"], "base": st["base"],
                            "hist": st["hist"], "tool": st["tool"], "by_model": st["by"] or {model: list(tot)},
                            "title": title, "config": {"mcp": [], "hooks": [], "plugins": []}})
        return out


PROVIDER = AntigravityProvider()
