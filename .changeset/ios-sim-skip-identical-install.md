---
'@e2e-dev/mobile-experimental': patch
---

Speed up `app.install()` on iOS simulators when the same `.app` or `.ipa` build is already installed; a running instance is still closed, and `reinstall: true` always installs.
