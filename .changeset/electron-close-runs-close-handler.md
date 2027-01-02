---
'@e2e-dev/electron': patch
---

Fix `screen.close()` on Electron skipping the window's `close` event. The app's close handler now runs, and a window that the handler keeps open, for example by hiding it, stays open.
