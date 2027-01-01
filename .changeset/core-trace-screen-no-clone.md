---
'@e2e-dev/core': patch
---

Speed up per-step screen diffing by rendering semantic trees without cloning an intermediate redacted tree and skipping diff map allocations on unchanged screens.
