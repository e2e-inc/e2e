---
'@e2e-dev/bidi': patch
---

`browser.waitForDownload` on a `connect` browser on another machine fails with `UNSUPPORTED_CAPABILITY`, saying the browser saved the file on its own machine, instead of a raw `ENOENT`.
