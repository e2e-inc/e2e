---
'@e2e-dev/bidi': patch
---

`session.save()` while a route is active no longer sends a request to the app's server for each origin it reads storage from. The engine answers that page load itself, but the route's intercept sent the request on first.
