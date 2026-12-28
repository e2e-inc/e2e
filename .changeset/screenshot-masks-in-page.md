---
'e2e': patch
'@e2e-dev/core': patch
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `toHaveScreenshot({ mask })` on the web drawing a mask away from its element when an endless CSS animation moves the element, and covering parent-page content drawn above a masked element inside a frame.

Each mask is now drawn inside its element's own document while the screenshot is taken. Engine authors can declare `masksInPage` to receive the `mask` locators in `observe` options as `masks`.
