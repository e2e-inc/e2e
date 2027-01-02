---
'@e2e-dev/mobile-experimental': patch
---

Improve `e2e doctor` for Android: warn when emulator hardware acceleration is unavailable, fail when the emulator for a stopped virtual device is not installed or a device does not report its API level, and reject directories, App Bundles, and unreadable or non-ZIP files in `app.appPath`.
