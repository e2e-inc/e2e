---
'@e2e-dev/bidi': patch
---

With `bidi({ headers })`, the browser's HTTP cache is off and pages can't register a service worker, as on `@e2e-dev/web`. A cached response or a service worker could answer a request without the configured headers.
