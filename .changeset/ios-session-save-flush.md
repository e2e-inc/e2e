---
'@e2e-dev/mobile': patch
---

Fix `session.save()` and `context.storage.get()` on local iOS simulators losing a cookie set just before the call, so restored sessions started signed out.

The engine now sends the app to the home screen, waits for iOS to suspend it, and brings it back. That usually adds a few seconds, at most 10, and counts toward the call's timeout.
