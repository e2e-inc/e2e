---
'@e2e-dev/web': patch
---

Fix `hover()` and `click()` on Chromium failing when moving the pointer onto the target closes it, for example when the host page removes or hides the target's iframe, or a popup closes itself on `mouseenter`. The action now resolves, as in Playwright.
