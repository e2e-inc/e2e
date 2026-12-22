---
"@e2e-dev/mobile": patch
---

After `app.install()` replaces the app a test has open, the next `app.open()` is a fresh launch. It applies the target's `app.launchArguments` and `app.permissions`, and accepts its own without `restart: true`.
