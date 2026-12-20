---
'@e2e-dev/web': patch
---

Fix `dragTo()` on Chromium dropping onto another element when the drag's first move shifts the iframe that holds the target. It now drops on the target where it moved to.
