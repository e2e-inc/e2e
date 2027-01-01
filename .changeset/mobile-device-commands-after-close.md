---
'@e2e-dev/mobile': patch
---

Fix `context.*` device commands failing with `APP_NOT_OPEN` when called after `app.close()`.

Device methods other than `context.foregroundApp()` now run after `app.close()` without launching an app, while `context.foregroundApp()` and screen reads still require `app.open()` or `screen.navigate()`.
