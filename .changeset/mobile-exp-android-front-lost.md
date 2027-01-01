---
'@e2e-dev/mobile-experimental': patch
---

Fix `app.open()` failing with "did not come to the front" on Android when another app, such as Settings, opened a page over the app just after it started. An app that is still running is now brought forward once more.
