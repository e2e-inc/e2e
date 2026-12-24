---
'@e2e-dev/mobile': patch
---

Fix `session.save()` and `context.storage.get()` on local iOS simulators losing a cookie the app received just before the call, so restored sessions started signed out. If the app is in front, the engine now sends it to the home screen, waits for iOS to suspend it, reads its storage, and brings it back. That usually takes a few seconds. The wait ends after 10 seconds or a third of the call's timeout, whichever is shorter. The wait counts toward that timeout, so a slow save under a short timeout can now fail with `OPERATION_TIMEOUT`.
