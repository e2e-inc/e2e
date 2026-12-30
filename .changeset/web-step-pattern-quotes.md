---
'@e2e-dev/web': patch
---

Fix step names that wrapped a string URL pattern in two pairs of quotes, such as `context.waitForResponse ""**/api""` in the list reporter and `STEP_NOT_AWAITED` messages. `context.route`, `context.unroute`, `context.waitForResponse`, `context.waitForRequest`, `context.trackRequests` (with its `waitFor` and `stop`), and `screen.waitForURL` now quote the pattern once.
