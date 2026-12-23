---
'e2e': patch
---

Fix `toHaveScreenshot()` on Chromium comparing or storing an unmasked screenshot when a `mask` matches an element inside a same-site iframe that a CSS transform rotates, skews, or mirrors, or inside an iframe that the page read did not reach on a large page. The assertion now fails, says why, and writes no screenshot.
