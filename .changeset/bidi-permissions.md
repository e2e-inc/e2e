---
'@e2e-dev/bidi': patch
---

A `bidi()` target takes `app.permissions`, `'all'` included, and sets each one for the app's origin in every attempt. Unlike on `@e2e-dev/web`, a permission can also be `'deny'` or `'reset'`. Before, a target that declared permissions was refused at config load. A `file:` app has no origin to set them for, so `app.permissions` on one is still refused.
