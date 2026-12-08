---
'@e2e-dev/bidi': patch
---

`bidi({ connect })` and a browser provider with an `http://` or `https://` CDP endpoint no longer follow a redirect from `/json/version`, which sent the endpoint's headers (a provider's API key) to the host the redirect named. The connect fails with the redirect's status instead; name the address it redirects to.
