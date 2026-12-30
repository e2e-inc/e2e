---
'e2e': patch
---

Fix the error for importing the removed `buildTraceEntry` from `e2e`, which told authors of a custom `cache.store` to return the trace as stored. It now says that `read` returns the source and its version.
