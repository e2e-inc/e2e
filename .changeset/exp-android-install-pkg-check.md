---
'@e2e-dev/mobile-experimental': patch
---

Fix `app.install()` on Android silently succeeding when the APK contains a different package than the configured `app.bundleId` and an older copy of `app.bundleId` is already installed.
