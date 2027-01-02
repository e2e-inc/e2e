---
'@e2e-dev/mobile-experimental': patch
---

Fix `openApp` dropping a deep link on `apksim:` devices when the app was first opened with the same link.

Opening an app right after installing it is faster, and relaunching or closing an app that hangs no longer uses up the whole timeout.
