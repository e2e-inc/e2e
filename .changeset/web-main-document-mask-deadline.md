---
'@e2e-dev/web': patch
---

Fix `screen.screenshot()` and `locator.screenshot()` on Chromium failing with `POLICY_DENIED` "the main document could not be masked" when the page's main thread was busy for more than 2 s: the main document's masks now get the rest of the call's time, and a child frame keeps the 2 s bound.
