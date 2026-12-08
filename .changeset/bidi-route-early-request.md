---
'@e2e-dev/bidi': patch
---

The first `browser.route()` no longer leaves a request hanging when the page sends it while the route is being added. Chromium can stop a request at the new intercept before it tells the engine the intercept's id; the engine now holds such a request until it knows the id, then routes it.
