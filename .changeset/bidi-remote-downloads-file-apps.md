---
'@e2e-dev/bidi': patch
---

`browser.waitForDownload` on a hosted browser reads each file through the provider's `downloads`, and a `file:` app on a hosted browser or `connect` is a config error, as on `web()`.
