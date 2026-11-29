---
'@e2e-dev/core': patch
---

`dragTo` on an engine that does not declare it fails with `UNSUPPORTED_CAPABILITY` before any node resolves, not after it waits out its timeout for the source.
