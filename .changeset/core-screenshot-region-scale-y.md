---
'@e2e-dev/core': patch
---

`locator.screenshot()` and `app.screenshot({ clip })` now compute the vertical crop scale from the viewport height when the screenshot matches a rounded logical viewport, such as Android dp, preventing vertical crop drift near the bottom edge.
