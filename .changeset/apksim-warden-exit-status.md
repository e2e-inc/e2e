---
'@e2e-dev/mobile-experimental': patch
---

Fix `apksim:` errors that only said the app ended. They now say when apksim could not start the app, when the app stopped responding (ANR), or when it crashed without a crash report.
