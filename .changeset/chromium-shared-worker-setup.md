---
"@e2e-dev/web": patch
---

Fix Chromium shared workers running without the context's setup. `app.logs` and `app.errors` now collect their console messages and uncaught errors, and `context.setNetwork('offline')`, `context.route()`, `context.waitForRequest()`, and `web({ headers })` cover their requests. Their requests also send the `User-Agent` and `Accept-Language` from `web({ userAgent, locale })`, and `navigator.language` reports the locale. `navigator.userAgent` inside a shared worker still reports the browser's own.
