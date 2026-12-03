---
'e2e': patch
'@e2e-dev/acp': patch
---

The `open_session` and `call` tools of `e2e mcp`, and the step tools `@e2e-dev/acp` serves to a coding agent, now carry `openWorldHint: true`, since they return what the app shows. `tools`, `close_session`, and `complete_step` keep `false`.
