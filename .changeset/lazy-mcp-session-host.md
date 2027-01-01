---
'e2e': patch
---

Defer loading the session host and test runner modules in `e2e mcp` until the first tool call, cutting idle MCP server memory and startup time.
