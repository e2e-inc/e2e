---
'@e2e-dev/web': patch
---

Fix `screen.screenshot()` and `locator.screenshot()` on Chromium failing with `POLICY_DENIED` "the main document could not be masked" when the page's main thread stays busy for more than 2 seconds.
