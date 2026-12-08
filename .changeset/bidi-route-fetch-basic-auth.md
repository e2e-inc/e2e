---
'@e2e-dev/bidi': patch
---

`route.fetch()` sends the `basicAuth` credentials to an origin that gets them, as the web engine's does. On Chromium the request a route holds has no `Authorization` header yet, since the browser adds it after answering the challenge, so the upstream call got a `401`. A request that carries its own `Authorization` keeps it.
