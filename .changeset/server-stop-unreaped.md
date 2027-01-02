---
'e2e': patch
---

Fix `e2e run` and `e2e session close` waiting out `shutdownTimeout` (10 seconds by default) for a `server()` that already exited, when npm or pnpm started it in a Linux container without an init process.
