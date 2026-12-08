---
'@e2e-dev/bidi': patch
---

`browser.waitForDownload` and `browser.waitForDownloads` work on a `bidi()` target, with the same signatures and results as on `web()`: each file is saved as a `download` artifact, and a `browser.goto` that turns into a download fails with "Download is starting". On Firefox, a PDF link now downloads the file instead of opening Firefox's viewer.
