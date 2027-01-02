---
'@e2e-dev/mobile-experimental': patch
---

Fix `context.setBiometrics()`, `context.setPermission()`, `context.pressRemote()`, `context.pressButton()`, `app.install()`, `app.uninstall()`, and `app.isInstalled()` throwing `ENGINE_FAILURE` or raw `TypeError` instead of `INVALID_ARGUMENT` on invalid arguments, and validate iOS `.app`/`.ipa` build paths in `e2e doctor`.
