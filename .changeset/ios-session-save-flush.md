---
'@e2e-dev/mobile': patch
---

Fix `session.save()` and `context.storage.get()` on local iOS simulators losing a cookie the app received just before the call, so restored sessions started signed out. The engine now sends the app to the home screen, waits until iOS suspends it, reads its storage, and brings the same process back to the front. A save with the app open takes a few seconds longer.
