# This setup

- **Every tool with a cap or a balance goes in the Metrics QUOTA block.** When a new one is set up (an API,
  an MCP server, a subscription), add `mods/agent-metrics/quotas/<tool>.py` with a `read()`: see
  `quotas/__init__.py` for the shape, `quotas/pixellab.py` for an example, `quotas/_mcp.py` to ask an MCP
  server. `quota.py` finds the file by itself and saves its readings to `data/agent-metrics/quota.db`.
- Commit and push finished changes, only the files you changed.
