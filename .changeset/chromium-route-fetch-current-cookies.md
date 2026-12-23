---
'@e2e-dev/web': patch
---

Fix Chromium `route.fetch()` sending no cookie that was set after the request was paused, for example by `context.setCookies()` or by the `Set-Cookie` of an earlier `route.fetch()`. When the paused request has no `cookie` header, including a `credentials: 'omit'` request, it now sends the context's current cookies for the URL, as Playwright does.
