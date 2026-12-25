---
'@e2e-dev/acp': patch
---

Fix an ACP agent step ending with `STEP_NO_CONCLUSION` when a tool call of an earlier step that timed out finished during it. The late call no longer cancels the agent's turn.
