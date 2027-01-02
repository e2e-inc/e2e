---
'@e2e-dev/mobile-experimental': patch
---

Reject scheme-less `host:port` values (such as `localhost:3000` or `shop.example.com:8443`) in `app.linkBase` with `INVALID_CONFIG` instead of parsing the hostname as a URL scheme.
