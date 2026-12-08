---
'@e2e-dev/bidi': patch
---

`route.fetch()` sends the configured `headers` when the request's origin gets them, as on `@e2e-dev/web`. It sent only the page's own headers, so a protected preview refused the upstream request.
