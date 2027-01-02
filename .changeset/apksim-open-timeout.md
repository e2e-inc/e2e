---
'@e2e-dev/mobile-experimental': patch
---

Fix `app.open()` on `apksim:` devices succeeding when its timeout ran out while waiting for the first screen to show content. It now fails with a timeout.
