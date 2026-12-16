---
'@e2e-dev/core': patch
---

Fix `locator.screenshot()` and `screen.screenshot({ clip })` misaligning the cut near the bottom edge on screens whose viewport is rounded to whole units, such as Android density-independent pixels (dp).
