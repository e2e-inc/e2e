---
'@e2e-dev/bidi': patch
---

`bidi({ connect })` and a browser provider with an `http://` or `https://` CDP endpoint open the WebSocket path `/json/version` names on the endpoint's own host and port, instead of the address in the response, so the handshake headers (a provider's API key) go only to the configured host. A Chromium behind a proxy that names `ws://localhost:<port>` there now connects too.
