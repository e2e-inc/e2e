---
'@e2e-dev/bidi': patch
---

`browser.waitForRequest` and `browser.waitForResponse` see a request or response that arrives while the engine starts keeping bodies for the attempt. Before, the first wait of an attempt could miss it and keep waiting for another one until it timed out.
