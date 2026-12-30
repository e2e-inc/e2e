---
'@e2e-dev/mobile-experimental': patch
---

Fix `doubleTap()`, `dblclick()`, and `tap({ count })` landing one tap too few on a physical iPhone or iPad. Every tap now lands, about 260 ms after the one before.
