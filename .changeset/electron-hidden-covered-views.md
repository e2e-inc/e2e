---
'@e2e-dev/electron': patch
---

Fix actions on Electron passing on a `WebContentsView` that the app hid or took out of its window, and on an element or a `tapAt()` point that another view of the window covers. Such actions now fail with `ACTION_FAILED`, and the hidden view's page reads as hidden.
