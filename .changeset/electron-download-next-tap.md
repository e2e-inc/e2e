---
'@e2e-dev/electron': patch
---

Fix a tap right after `context.waitForDownload()` on Electron sometimes doing nothing. `waitForDownload()` now returns only once the window can take input again.
