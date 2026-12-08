---
'@e2e-dev/bidi': patch
---

A `bidi()` target takes `headers`, `basicAuth`, and `credentialOrigins`, as on `@e2e-dev/web`. The headers go only on requests to the app's origin and the listed origins, and the credentials answer only their challenges. A `secrets.get()` password is redacted, with the `Authorization` value made of it.
