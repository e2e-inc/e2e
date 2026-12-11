---
"@e2e-dev/acp": patch
---

Add per-call `agent.act(..., { tools })` support to `claudeCode()`, `codex()`, `devin()`, `antigravity()`, and `acp()`.

When a step passes a tool not in the current session, the executor starts a fresh session. Listed tools mask registered secrets in `description`, `title`, `$comment`, and validation errors, respect custom `toModelOutput`, and fail fast before starting if a schema is not an object or has an invalid MCP tool name.

Requires `e2e` 0.26.0+ (0.27.0+ for per-call `tools`).
