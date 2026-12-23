---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `locator.screenshot()` and `expect(locator).toHaveScreenshot()` keeping only the on-screen part of a match that fits the viewport but hangs past its edge, such as a `position: fixed` sheet. The image now has the match's whole size, as in Playwright, with the part off screen left transparent.
