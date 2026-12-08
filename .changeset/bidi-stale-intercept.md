---
'@e2e-dev/bidi': patch
---

A route added just before an attempt ended no longer leaves its intercept behind for the next attempt. The next attempt's first route used to take that intercept and keep the browser's HTTP cache on, so a cached response could skip the route. A data collector added the same way is removed too, instead of keeping response bodies until the browser closes.
