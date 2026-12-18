"""Call a tool of an HTTP MCP server Claude Code already has, with the headers in ~/.claude.json."""
import json, os, urllib.request


def server(name):
    """The user-wide entry, else the first project's; None when it isn't configured."""
    try:
        with open(os.path.join(os.path.expanduser("~"), ".claude.json"), encoding="utf-8") as f:
            d = json.load(f)
    except (OSError, ValueError):
        return None
    for c in [d, *(d.get("projects") or {}).values()]:
        s = (c.get("mcpServers") or {}).get(name)
        if s and str(s.get("url") or "").startswith("https://"):
            return s
    return None


def call(srv, tool, timeout=15):
    """The tool's text answer. Raises when the server refuses."""
    headers = {k: os.path.expandvars(v) for k, v in (srv.get("headers") or {}).items()}
    headers.update({"Content-Type": "application/json", "Accept": "application/json, text/event-stream", "User-Agent": "quota-reader"})
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool, "arguments": {}}}).encode()
    with urllib.request.urlopen(urllib.request.Request(srv["url"], data=body, headers=headers), timeout=timeout) as r:
        text = r.read().decode("utf-8")
    # plain JSON, or an event stream with the answer on a "data:" line
    for line in [text] if text.lstrip().startswith("{") else [x[5:] for x in text.splitlines() if x.startswith("data:")]:
        d = json.loads(line)
        if d.get("error"):
            raise RuntimeError(d["error"].get("message") or "MCP error")
        if "result" in d:
            out = "\n".join(c.get("text", "") for c in d["result"].get("content") or [])
            if d["result"].get("isError"):
                raise RuntimeError(out[:120] or "tool failed")
            return out
    raise RuntimeError("no answer")
