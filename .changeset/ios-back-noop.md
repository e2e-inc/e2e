---
'@e2e-dev/mobile-experimental': patch
---

Fix `screen.back()` on iOS simulators passing when there is nothing to go back to. It now fails with `ACTION_FAILED` when the back swipe changes nothing, such as on a root screen or a sheet, as in `@e2e-dev/mobile`.
