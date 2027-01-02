---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Speed up `click()`, `fill()`, `press()`, `check()`, and `uncheck()` and browser context setup on Chromium by sending fewer DevTools messages.
