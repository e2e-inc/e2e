---
'@e2e-dev/electron': patch
---

Fix `screen.screenshot()` and `toHaveScreenshot()` on Electron leaving out the `WebContentsView`s that a window draws over the shown part of its page.
