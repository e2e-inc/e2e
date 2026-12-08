---
'@e2e-dev/bidi': patch
---

`route.fetch()` on Chromium no longer sends an empty POST when the browser keeps back the request's body, as it does for a form navigation that uploads a file. It now fails with `ACTION_FAILED` before contacting the server; call `route.continue()` or `route.fulfill()` for such a request.
