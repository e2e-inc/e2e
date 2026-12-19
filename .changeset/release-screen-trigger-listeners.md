---
'@e2e-dev/web': patch
---

Prevent MCP and CLI sessions from staying blocked after a screen trigger stops waiting for a request, response, or download. Upgrade `@e2e-dev/web` together with `e2e`.

The web engine keeps a tab out of `context.screens()` and `context.waitForScreen()` until setup finishes, and a tab that fails setup never appears.
