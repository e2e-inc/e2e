---
'@e2e-dev/bidi': patch
---

On Firefox, the request `browser.waitForRequest()` returns, and `request` of the response `browser.waitForResponse()` returns, have `postData`. Firefox gives a request body only through the browser's data collector, which the waits did not read.
