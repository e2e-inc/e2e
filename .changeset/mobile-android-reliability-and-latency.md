---
'@e2e-dev/mobile': patch
---

Improve Android reliability and reduce local setup overhead in `@e2e-dev/mobile`.

`fill()` now retries when an Android field shifts before input is sent, `check()` and `uncheck()` keep polling across incomplete Android accessibility captures, AppCompat and Material 3 Android widget classes map to standard roles for `getByRole()`, and local device provisioning reuses a single device inventory lookup instead of listing devices per slot.
