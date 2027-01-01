---
'@e2e-dev/mobile': patch
'@e2e-dev/mobile-experimental': patch
---

Fix saved sessions, `context.storage.get()`, and `context.storage.set()` leaving out WebView cookies on local iOS 26 simulators, so a restored session could open signed in as another user.

All apps on an iOS 26 simulator share these cookies, so restore and cleanup replace or remove them for every app.
