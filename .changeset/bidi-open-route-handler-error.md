---
'@e2e-dev/bidi': patch
---

`app.open()` on `bidi()` fails with the error of a route handler that threw on its document request, as `browser.goto()` does and as the web engine does, instead of a generic `net::ERR_FAILED` that left the handler's error to fail the next step.
