---
'@e2e-dev/mobile': patch
---

Reset the app's permissions in `context.storage.clear()` on an iOS simulator, as on Android. The app asks again for a permission an earlier test granted or denied, unless `app.permissions` sets it. A local simulator keeps the notification permission, which `simctl` cannot reset, and a runtime that refuses the reset keeps them all.
