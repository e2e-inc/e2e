---
"@e2e-dev/mobile": patch
---

`context.clearLocation()` on a local iOS simulator now stops the simulated location and keeps the app's location permission. It used to deny the permission and leave the location on. If agent-device does not list the session, such as with no app open, it still denies the permission. To deny it, call `context.setPermission('location', 'deny')`.
