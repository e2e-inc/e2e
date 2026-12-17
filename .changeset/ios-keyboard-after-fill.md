---
'@e2e-dev/mobile': patch
---

Fix taps and `scrollUntilVisible()` using the old layout when the iOS keyboard opens, or comes back, late after `fill()`, `clear()`, or a tap on a text field.
