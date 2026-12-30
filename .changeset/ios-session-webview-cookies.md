---
"@e2e-dev/mobile": patch
---

Fix saved sessions, `context.storage.get()`, `context.storage.set()`, and `launch` with `storage` leaving out WebView cookies on local iOS 26 simulators, so a restored session could open signed in as another user. All apps on such a simulator share these cookies, so restore and cleanup replace or remove them for every app.
