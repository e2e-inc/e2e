---
'@e2e-dev/mobile': patch
---

Fix `session.save()` and `context.storage.get()` on local iOS simulators losing a cookie that the app in front received just before the call, so restored sessions started signed out. The engine now sends that app to the home screen, waits for iOS to suspend it, reads the storage, then brings it back. The wait usually takes a few seconds and ends after 10 seconds or a third of the call's timeout, whichever is shorter. It counts toward that timeout, so a slow save under a short timeout can now fail with `OPERATION_TIMEOUT`.
