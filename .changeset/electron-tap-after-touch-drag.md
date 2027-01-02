---
'@e2e-dev/electron': patch
---

Fix the first `tap()` after a touch `dragTo()` on `electron({ touchscreen: true })` sending no click on Linux. Chromium read the end of the drag as a fling and used the next tap to stop it.
