---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `LOCATOR_NOT_FOUND` so it keeps the engine's reason when a locator's node is gone, and a wait that ends on an unreadable screen names that reason.
