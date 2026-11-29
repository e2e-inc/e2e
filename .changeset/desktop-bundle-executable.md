---
'@e2e-dev/desktop': patch
---

`e2e doctor` and the start of a run now refuse an `app.appPath` bundle whose executable is missing, as a build cut short can leave it, naming the missing file. Before, the bundle passed and the first `app.open()` failed when macOS refused to launch it.
