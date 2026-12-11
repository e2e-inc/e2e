---
'@e2e-dev/bidi': patch
---

Support `bidi({ headers, credentialOrigins })` and `app.basicAuth` scoped to the app's origin and `credentialOrigins`, bypassing HTTP cache and blocking service workers when `headers` is set.
