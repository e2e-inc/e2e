---
'@e2e-dev/acp': patch
---

Add each tool call's arguments and the runner's reply to the `--debug` transcript of steps on `claudeCode()`, `codex()`, `devin()`, `antigravity()`, and `acp()`, which listed tool names only.

A step that times out or is cancelled mid-turn now keeps its transcript.
