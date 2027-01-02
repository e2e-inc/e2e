---
'@e2e-dev/mobile-experimental': patch
---

Fix `context.setAirplaneMode()` and `context.setNetwork('online')` on Android resolving before the default network finishes disconnecting or reconnecting.
