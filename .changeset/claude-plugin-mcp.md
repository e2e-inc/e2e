---
"e2e": patch
---

Restore automatic e2e MCP server registration in the Claude Code plugin (matching the Codex and Cursor plugins).

If you previously registered it in your project with `e2e init --mcp`, remove that project entry once the plugin is installed so agents do not see duplicate tools.
