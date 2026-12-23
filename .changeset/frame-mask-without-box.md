---
'e2e': patch
---

Fix `toHaveScreenshot()` on Chromium comparing or storing an unmasked screenshot when a `mask` matches an element inside an iframe that a CSS transform rotates, skews, or mirrors. The assertion now fails, says why, and writes no screenshot.
