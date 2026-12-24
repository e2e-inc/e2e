---
'@e2e-dev/mobile': patch
---

Fix `session.save()` and `context.storage.get()` on local iOS simulators losing a cookie the app received just before the call, so restored sessions started signed out. If the app is running, the engine now waits for iOS to suspend it before it reads the storage. An app in front goes to the home screen first and comes back afterwards. The wait usually takes a few seconds and ends after 10 seconds or a third of the call's timeout, whichever is shorter. It counts toward that timeout, so a slow save under a short timeout can now fail with `OPERATION_TIMEOUT`.
