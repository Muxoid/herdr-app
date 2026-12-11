"""Agent providers for collect.py: one module per coding agent the panel can show.

A provider reads one agent's own files (read-only, never credentials) and returns session entries in the shape
the mod expects. To add an agent: write a module with a `Provider` subclass and list it in PROVIDERS below.

    class Provider:
        name = "claude"
        def sessions(self, roots, cache, found): ...

    roots  [(path, native)]: Claude config folders, this machine's own first. An agent's home is found
           beside them (see common.sibling_homes), so one WSL run sees both OSes.
    cache  the collector's offsets file, as a dict. Use keys no other provider uses ("codex:<file>").
    found  a list: append the hc message events the agent received (common.hc_message).
    returns a list of session dicts; each has "agent", "session", "cwd", "pid", "started", "mtime", "account",
            "in", "out", "cache_read", "cache_write", "turn", "turns", "tools", "model", "ctx", "base", "hist",
            "tool", "by_model", "title", "config", and optionally "cache_key" (the cache entry to keep) and
            "window" / "plan" (agents that know their own context window or plan limit).
"""


class Provider:
    name = ""

    def sessions(self, roots, cache, found):
        raise NotImplementedError


MODULES = ["claude", "codex", "grok", "antigravity"]  # order of the entries in the output


def all_providers():
    """The providers, each imported on its own: one that fails to load is reported on stderr and skipped."""
    import importlib, sys
    out = []
    for name in MODULES:
        try:
            out.append(importlib.import_module(f"{__name__}.{name}").PROVIDER)
        except Exception as e:
            print(f"provider {name}: {e}", file=sys.stderr)
    return out
