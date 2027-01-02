---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `e2e run --step` and `screen.pause()` printing the first tab when the held step or the pause belongs to another screen, such as a popup from `context.waitForScreen()`. The hold now prints the screen that the step or pause waits on.
