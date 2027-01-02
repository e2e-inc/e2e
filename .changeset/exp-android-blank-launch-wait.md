---
'@e2e-dev/mobile-experimental': patch
---

Fix `app.open()` on Android returning while the app still shows a blank screen, such as on a relaunch after `context.setLocale()`. It now waits up to 3 seconds for the first content, and fails if the screen cannot be read at all.
