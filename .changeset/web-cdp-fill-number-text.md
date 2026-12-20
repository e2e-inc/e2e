---
'@e2e-dev/web': patch
---

Fix `locator.fill()` on Chromium passing for text that a number input cannot hold, such as `Infinity` or `0x10`, while the input emptied or changed its value. It now fails with `ACTION_FAILED` and leaves the value unchanged.
