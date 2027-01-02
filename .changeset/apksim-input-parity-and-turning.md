---
'@e2e-dev/mobile-experimental': patch
---

Fix `multiTap` on `apksim:` devices sending only some of its taps when the timeout is too short. It now fails before the first tap.

`press('Backspace')` also now fails when no text field has focus, and a popup that reaches past the screen edge no longer slows each screen read by 1 second.
