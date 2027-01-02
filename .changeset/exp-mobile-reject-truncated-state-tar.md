---
'@e2e-dev/mobile-experimental': patch
---

Reject truncated tar archives (partial headers or missing 1024-byte EOF zero blocks) during `storage.set()` before modifying device app data.
