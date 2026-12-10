---
"@e2e-dev/mobile": patch
---

`prepare` no longer opens the pinned app on each device before the run. It boots the device and, on iOS, starts the automation runner. The first `app.open()` launches the app once, with the target's launch arguments and permissions, instead of relaunching an app the warm-up had just opened. A test that never calls `app.open()` starts with the app closed.
