---
'e2e': patch
'@e2e-dev/acp': patch
---

Set `openWorldHint: true` on `e2e mcp` (`open_session`, `call`, `close_session`) and `@e2e-dev/acp` step tools that interact with external apps or run code.

`tools` and `complete_step` keep `openWorldHint: false`.
