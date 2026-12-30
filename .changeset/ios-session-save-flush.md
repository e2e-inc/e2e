---
'@e2e-dev/mobile': patch
---

Fix `session.save()` and `context.storage.get()` on local iOS simulators losing a cookie set just before the call, so restored sessions started signed out.

The engine now sends the app to the home screen, waits up to 10 seconds for iOS to suspend it, and brings it back. This can add 10 seconds or more to a save, and counts toward the call's timeout.
