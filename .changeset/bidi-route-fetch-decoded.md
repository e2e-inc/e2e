---
'@e2e-dev/bidi': patch
---

`route.fetch()` drops `content-encoding` and `content-length` from a compressed response's headers, since its body is already decoded. Fulfilling a route with those headers told the browser to decode the body again, and Firefox failed the request with `NS_ERROR_INVALID_CONTENT_ENCODING`.
