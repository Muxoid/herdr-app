"""PixelLab: the plan's generations left this cycle, and prepaid credits (its MCP get_balance; costs nothing)."""
import re, time
from datetime import datetime

from . import _mcp, window


def read():
    srv = _mcp.server("pixellab")
    if not srv:
        return None
    p = {"id": "pixellab", "name": "PIXELLAB", "as_of": None, "error": None, "windows": []}
    try:
        text = _mcp.call(srv, "get_balance")
    except Exception as e:
        p["error"] = f"balance failed: {e}"
        return p
    f = dict(re.findall(r"^(\w+): (.*)$", text, re.M))

    def num(key):
        m = re.search(r"-?[\d,]+(?:\.\d+)?", f.get(key, ""))
        return float(m.group().replace(",", "")) if m else None

    try:
        resets = int(datetime.fromisoformat(f.get("generations_reset", "").strip()).timestamp() * 1000)
    except ValueError:
        resets = None
    if num("generations_remaining") is not None:
        p["windows"].append(window("GENS LEFT", num("generations_remaining"), num("generations_total"), "generations", resets))
    if num("credits") is not None:
        p["windows"].append(window("CREDITS LEFT", num("credits"), None, "usd"))
    if p["windows"]:
        p["as_of"] = int(time.time() * 1000)
    else:
        p["error"] = "balance answer not understood"
    return p
