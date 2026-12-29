---
'@e2e-dev/mobile-experimental': patch
---

The engine now works hosted through `@e2e-dev/remote`: `screen.locator()` resolves on the runner, `app.install(path)` sends that build to the host, and `e2e run --device` picks the device there.
