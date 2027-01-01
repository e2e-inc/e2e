---
'@e2e-dev/web': patch
---

Fix Chromium sending a shared worker's requests without `app.headers`, and leaving them out of `context.trackRequests()`, `context.waitForRequest()`, and `context.waitForResponse()`.
