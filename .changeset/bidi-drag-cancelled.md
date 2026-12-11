---
'@e2e-dev/bidi': patch
---

Fix `dragTo` and `swipeTo` on `bidi()` targets doing nothing when the page cancels `dragstart`.

The engine now falls back to a pressed pointer drag so pointer-sorted lists receive the drag.
