---
'@e2e-dev/web': patch
---

Fix a false `STEP_NOT_AWAITED` when `toPass()` or `context.waitForScreen()` times out while a predicate of `context.waitForRequest()`, `context.waitForResponse()` or `tracker.waitFor()` awaits a step.
