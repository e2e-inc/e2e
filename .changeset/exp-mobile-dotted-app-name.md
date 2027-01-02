---
'@e2e-dev/mobile-experimental': patch
---

Fix `app.bundleId` and `app.install(path, { app })` treating a display name containing a dot (such as `"Acme Shop 2.0"` or `"Dr."`) as a bundle ID or package name.
