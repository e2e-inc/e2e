---
e2e: patch
'@e2e-dev/core': patch
---

Honor `cache.store.writable: false` for writes and evictions. A failed attempt can no longer replace a recording after an earlier check passed.
