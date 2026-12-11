---
'@e2e-dev/core': patch
'e2e': patch
---

Pass `artifact.file` (disk path) and an `AbortSignal` to `artifacts.store` so uploads can stream without buffering in memory.

Each `put` and `putLink` now aborts after 5 minutes so hung uploads cannot stall a test. `artifact.bytes` still works lazily and is deprecated.
