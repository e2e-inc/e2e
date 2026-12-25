---
'@e2e-dev/acp': patch
---

Fix `agent.act` on `claudeCode()`, `codex()`, `devin()`, `antigravity()`, and `acp()` skipping actions when the agent sends `complete_step` in the same batch as them.

The verdict now waits for the actions sent ahead of it. If one of them fails, the agent has to read that result and send its verdict again.
