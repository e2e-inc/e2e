---
'@e2e-dev/web': patch
---

Speed up locator actions such as `check()`, `click()`, and `fill()` on Chromium on large pages. An action now reads the page once when the page did not change after the locator found its element, so it takes about as long as `count()` and not twice as long.
