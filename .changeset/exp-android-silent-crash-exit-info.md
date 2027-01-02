---
'@e2e-dev/mobile-experimental': patch
---

Fix Android `app.open()` missing silent first crashes (where Android kills the process without showing a crash dialog) by inspecting `dumpsys activity exit-info` on Android 11+ when a previously opened app process has died.
