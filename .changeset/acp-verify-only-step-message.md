---
'@e2e-dev/acp': patch
---

Shorten the step message `claudeCode()`, `codex()`, `devin()`, `antigravity()`, and `acp()` send on `agent.assert`: it names the tools that work instead of listing every tool that does not.

After a cached replay hands a step to the agent, the message says why the replay stopped in plain words instead of a code such as `end-mismatch`.
