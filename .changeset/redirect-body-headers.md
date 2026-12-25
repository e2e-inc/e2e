---
'@e2e-dev/web': patch
---

Fix `route.continue({ headers })` restoring inherited body headers such as `Content-Type` when a redirect changes a POST to a GET.
