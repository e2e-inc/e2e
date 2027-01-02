---
'@e2e-dev/dom': patch
'@e2e-dev/electron': patch
---

Fix `setInputFiles()` with a folder on Electron resolving without attaching the folder's files when a file chooser that the app opened earlier is still open. It now fails with `ACTION_FAILED`.
