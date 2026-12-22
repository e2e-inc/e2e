---
'@e2e-dev/web': patch
---

Fix `toHaveScreenshot()` and `screen.screenshot()` on Chromium and Firefox capturing fallback text inside an iframe while the iframe's web font is still loading. The capture now waits for the fonts of every frame on the page, so a `frameLocator()` element screenshot gets the loaded font as in Playwright.
