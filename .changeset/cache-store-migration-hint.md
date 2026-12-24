---
'e2e': patch
---

Fix the error for importing the removed `buildTraceEntry` from `e2e`, which told authors of a custom `cache.store` to return the trace as stored. It now shows the entry that `read` returns.
