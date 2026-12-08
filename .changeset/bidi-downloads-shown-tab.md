---
'@e2e-dev/bidi': patch
---

`browser.waitForDownload` and `waitForDownloads` on a `bidi()` target take only the downloads of the tab active when the wait starts and of its frames, as on `web()`. A download another tab started first was attached instead.
