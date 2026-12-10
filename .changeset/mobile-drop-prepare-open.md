---
"@e2e-dev/mobile": patch
---

`prepare` no longer opens the pinned app on each device before the run. It boots the device and, on iOS, starts the automation runner. The first `app.open()` launches the app once, with the target's launch arguments and permissions, instead of relaunching an app the warm-up had just opened. A test that skips `app.open()` finds whatever the device last showed, so start each test with it.
