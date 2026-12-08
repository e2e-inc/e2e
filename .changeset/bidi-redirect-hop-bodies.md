---
'@e2e-dev/bidi': patch
---

A response a `bidi()` wait returns reads its own body when the request redirected. `waitForResponse('**/final')` after a route fulfilled `/next` with a 302 read the route's redirect body, and a wait for a server's 302 read the final response's bytes. A redirect's `body()` now fails with `ACTION_FAILED`, as on `web()`.
