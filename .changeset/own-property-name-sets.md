---
'@e2e-dev/core': patch
'e2e': patch
---

Fix error-code and MCP tool lookups treating inherited `Object.prototype` names (`constructor`, `toString`, `__proto__`) as valid.

Step verdicts and agent error codes now check own properties only, `e2e mcp` returns `UNKNOWN_TOOL` for inherited names, and a project tool named `toString` is no longer dropped as a clash.
