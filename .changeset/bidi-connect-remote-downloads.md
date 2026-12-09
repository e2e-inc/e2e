---
'@e2e-dev/bidi': patch
---

`browser.waitForDownload` on a `connect` browser on another machine fails with `UNSUPPORTED_CAPABILITY`, saying the browser saved the file on its own machine, instead of a raw `ENOENT`. A path the attached browser names outside the attempt's download folder fails with `UNSUPPORTED_CAPABILITY` too, so no other file on the runner's machine becomes an artifact.
