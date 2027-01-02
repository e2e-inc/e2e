---
'@e2e-dev/mobile-experimental': patch
---

Speed up `app.install()` on Android when the same APK is already installed, which no longer transfers and installs it again. The app is still stopped and keeps its data, and `reinstall: true` always installs.
