---
'@e2e-dev/electron': patch
---

Fix `screen` on Electron binding to a `WebContentsView` of a window when the view loads before the window's own page. `app.open()` now waits for the window's page.
