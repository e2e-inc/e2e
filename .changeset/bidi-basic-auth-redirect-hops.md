---
'@e2e-dev/bidi': patch
---

`bidi({ basicAuth })` answers the challenge of each hop of a redirect within the app's origin and `credentialOrigins`. A second hop's challenge was refused, so its `401` page showed. On Firefox, a challenge after a redirect to another origin is now scoped by that origin: Firefox names the first hop's URL in it, and the engine used to answer it with the credentials when that first hop was in scope.
