---
'e2e': patch
'@e2e-dev/core': patch
'@e2e-dev/web': patch
---

Fix the `CLEANUP_TIMEOUT` failure for a route or dialog handler that never settles: it now says a handler was still running (on `@e2e-dev/web`, which kind) instead of only "settling the attempt timed out".
