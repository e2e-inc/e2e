---
'@e2e-dev/mobile-experimental': patch
---

Speed up `app.install()` on a physical iPhone or iPad that already has the same build: the app is closed, as after any install, and the build is not sent again. A changed build, an app that was removed or replaced since, and `reinstall: true` still install in full.
