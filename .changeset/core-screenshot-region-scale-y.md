---
'@e2e-dev/core': patch
---

`locator.screenshot()` and `app.screenshot({ clip })` now drift less near the bottom edge on tall screens with a rounded logical viewport, such as Android density-independent pixels (dp). A crop edge can still be off by a few pixels from rounding.
