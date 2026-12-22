---
'@e2e-dev/web': patch
---

Fix `hover()` on Chromium failing with `LOCATOR_NOT_FOUND` when the hovered element navigates the page on `mouseover`. The hover now resolves, as in Playwright.
