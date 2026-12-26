---
"@e2e-dev/mobile": patch
---

`context.clearLocation()` on a local iOS simulator with an app open now stops the simulated location and keeps the app's location permission. It used to deny the permission and leave the location on. If agent-device cannot list its sessions, it still denies the permission. To deny it, call `context.setPermission('location', 'deny')`.
