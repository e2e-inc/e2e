---
e2e: patch
'@e2e-dev/core': patch
---

Honor `cache.store.writable: false` for writes and evictions. Prevent a failed attempt from replacing a recording it saw during replay or at settlement, even if an earlier check passed. In a standalone `@e2e-dev/core` session, a caught agent step failure also blocks replacing recordings from earlier steps.
