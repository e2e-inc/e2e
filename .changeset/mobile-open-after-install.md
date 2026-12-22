---
"@e2e-dev/mobile": patch
---

After `app.install()` replaces the app a test has open, the next `app.open()` or `screen.navigate()` starts it fresh, with the target's `app.launchArguments` and `app.permissions`. `app.open()` also takes its own without `restart: true`.
