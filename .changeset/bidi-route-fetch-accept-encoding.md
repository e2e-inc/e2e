---
'@e2e-dev/bidi': patch
---

`route.fetch()` sends the request's `Accept-Encoding`, or the one `headers` configures, instead of always asking for `identity`. A server that refuses an uncompressed response (for example with `Accept-Encoding: gzip, identity;q=0` configured) used to answer `406` through `route.fetch()` while the browser got `200`.
