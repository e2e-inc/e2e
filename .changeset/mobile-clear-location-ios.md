---
"@e2e-dev/mobile": patch
---

`context.clearLocation()` on a local iOS simulator now stops the simulated location and keeps the app's location permission. It used to deny the permission and leave the location on. To deny it, call `context.setPermission('location', 'deny')`.
