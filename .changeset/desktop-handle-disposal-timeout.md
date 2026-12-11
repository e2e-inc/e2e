---
'@e2e-dev/desktop': patch
---

Fix desktop handle disposal ignoring the caller's timeout when restoring the clipboard and quitting the app.

Clipboard restoration now uses at most half the cleanup budget so enough time remains to quit the app.
