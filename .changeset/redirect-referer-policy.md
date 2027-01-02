---
'@e2e-dev/web': patch
---

Fix Chromium sending the full page URL, query included, as `Referer` to another origin after a redirect when `app.headers` is set or a route calls `route.continue({ headers })`. The browser's referrer policy now applies, as it does without them.
