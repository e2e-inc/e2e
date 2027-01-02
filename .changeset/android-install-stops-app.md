---
'@e2e-dev/mobile-experimental': patch
---

Fix `app.install()` on Android 17 reopening a running app on its old screen after an update, which could replace the next `app.open()`. The app is now stopped before it is updated.
