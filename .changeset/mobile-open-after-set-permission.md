---
"@e2e-dev/mobile": patch
---

Fix `app.open()` after `context.setPermission()` ends the running app. The next `app.open()` or `screen.navigate()` starts it fresh, with the target's `app.launchArguments` and `app.permissions`. `app.open()` also takes its own without `restart: true`.
