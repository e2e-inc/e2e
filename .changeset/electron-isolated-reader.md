---
'@e2e-dev/electron': patch
---

Fix every Electron locator failing on a page whose scripts declare a global named like a built-in, such as `Map` or `Set`, or whose form or image names shadow a `document` property, such as `title`. Electron now reads the window from an isolated world, as Chromium does on `web()`.
