---
'@e2e-dev/mobile-experimental': patch
---

Fix `fill()` on `apksim:` devices when another field earlier in the tree holds focus or when using `keyDelayMs` on a formatted field that shows a value such as `$0.00` after clearing.
