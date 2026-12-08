---
'@e2e-dev/bidi': patch
---

When the browser refuses to save one attempt's downloads, `browser.waitForDownload` and `waitForDownloads` fail with `UNSUPPORTED_CAPABILITY` for that attempt only. Before, every later attempt in the same worker failed the same way, even when the browser would have saved its downloads.
