"""One file per tool with a cap or a balance, shown in the Metrics QUOTA block. quota.py finds them by itself.

A file defines read(), returning None when the tool is not set up on this machine, else:
  {"id", "name", "as_of": ms, "error": str|None, "windows": [window(...), ...]}
quota.py saves each reading to quota.db, and shows the last saved one when read() fails.
Files starting with "_" are helpers. Never print or save a credential.
"""


def window(name, left=None, total=None, unit="", resets=None, group=""):
    """A balance: `left` of `total` (None: no cap, so no bar). unit "usd" shows as dollars."""
    used = None
    if left is not None and total:
        used = max(0.0, min(100.0, 100.0 * (total - left) / total))
    return {"group": group, "name": name, "used": used, "resets": resets, "off": False,
            "left": left, "total": total, "unit": unit}
