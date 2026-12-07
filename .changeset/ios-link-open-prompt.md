---
'@e2e-dev/mobile': patch
---

On a local iOS simulator, `device.openLink` and `app.open(path)` open a
custom-scheme link directly in the app when you name the app by its bundle
id and the app declares that scheme in `Info.plist`, without stopping at
iOS's "Open in ...?" prompt.
