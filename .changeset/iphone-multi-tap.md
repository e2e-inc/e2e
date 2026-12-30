---
'@e2e-dev/mobile-experimental': patch
---

Fix `doubleTap()`, `dblclick()`, and `tap({ count })` landing one tap too few on a physical iPhone or iPad. Every tap now lands, about 260 ms after the one before. A count that takes longer than the call's timeout fails before the first tap and says how long it takes, so raise `timeout` for it.
