---
'@e2e-dev/web': patch
---

Fail `context.screens()`, `context.waitForScreen()`, `screen.isClosed()`, `screen.isActive()`, and `screen.close()` with `ENGINE_FAILURE` when the local browser closes before or during the call. With `connect.reconnectEndpoint`, `screen.close()` also fails when the connection drops before the browser confirms the close.
