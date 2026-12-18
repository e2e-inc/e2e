---
'@e2e-dev/web': patch
---

Fix service workers on Chromium ignoring `userAgent`, `locale`, and `app.basicAuth`. Their requests now send the configured `User-Agent` and `Accept-Language`, and a basic auth challenge from the app gets the credentials, as on a page.
