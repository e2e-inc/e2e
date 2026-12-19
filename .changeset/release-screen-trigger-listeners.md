---
'@e2e-dev/web': patch
---

Prevent MCP and CLI sessions from staying blocked after a screen trigger stops waiting for a request, response, or download. Upgrade `@e2e-dev/web` together with `e2e`.

The web engine lists a tab opened by `context.newScreen()` only after setup succeeds, so a failed setup cannot leave a blank tab in `context.screens()` or `context.waitForScreen()`.
