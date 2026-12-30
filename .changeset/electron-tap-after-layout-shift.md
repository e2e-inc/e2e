---
'@e2e-dev/electron': patch
---

Fix `tap()` clicking another element when moving the pointer onto the target changed the layout, for example by closing a hover menu. The tap now presses the target where it moved to.
