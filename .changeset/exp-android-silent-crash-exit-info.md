---
'@e2e-dev/mobile-experimental': patch
---

Fix `app.open()` treating an Android app that crashed without a crash dialog as still running, even when another app was opened in between. On Android 11 and later it now relaunches the app with its declared launch arguments and permissions.

Reading the screen after the open app crashed now fails with an error that names the app, instead of returning the screen behind it.
