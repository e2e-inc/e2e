---
'@e2e-dev/electron': patch
---

Fix `screen.keyboard.type()` right after `app.open()` losing the keys on Linux: `app.open()` now waits for the first window to draw a frame, so an `autofocus` field has focus before input arrives.
