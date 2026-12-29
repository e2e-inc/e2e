---
'@e2e-dev/mobile': patch
---

Fix `screen.keyboard.dismiss()` right after `fill()` on a physical iPhone returning with the keyboard about to come back. It now waits for the keyboard to return and drags it away.
