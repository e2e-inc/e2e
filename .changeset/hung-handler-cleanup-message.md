---
'e2e': patch
'@e2e-dev/core': patch
---

Fix the `CLEANUP_TIMEOUT` failure for a route or dialog handler that never settles: it now names the hung handler instead of only saying "settling the attempt timed out".
