---
'@e2e-dev/mobile-experimental': patch
---

Fix `context.home()` and `context.pressButton()` failing with `ACTION_FAILED` right after a tap on a physical iPhone or iPad, and `context.setOrientation()` returning there before the screen has turned. A `context.alert()`, a tap, or a `screen.viewport()` that follows a rotation no longer acts on the old orientation.
