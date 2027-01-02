---
'@e2e-dev/mobile-experimental': patch
---

Fix iOS Simulator dropping deep links sent immediately after `app.open()` or by `screen.navigate()` when starting an app with `app.launchArguments`.
