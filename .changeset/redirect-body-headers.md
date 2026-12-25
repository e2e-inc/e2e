---
'@e2e-dev/web': patch
---

Fix `route.continue({ headers })` restoring body headers such as `Content-Type` when a redirect changes a POST to a GET.
