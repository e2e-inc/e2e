---
'e2e': patch
'@e2e-dev/core': patch
---

Fix a locator assertion or `locator.waitFor()` that times out while the page's main thread is busy failing with `ACTION_FAILED` "operation timed out". It now fails with `ASSERTION_FAILED` or `LOCATOR_NOT_FOUND` at its timeout, so `expect.soft()` keeps the failure and the test continues.
