---
'@e2e-dev/bidi': patch
---

While a test has a `browser.route`, the browser's HTTP cache is off, as on `@e2e-dev/web`. A response the cache kept answered the request without running the route, so `route.continue()` could return a cached response.
