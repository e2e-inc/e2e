---
'@e2e-dev/mobile-experimental': patch
---

Wait briefly for an app's first visible content before a cold `app.open()` returns on `apksim:` devices.

Immediate snapshots and settle checks after a cold launch no longer see an empty wrapper screen before React Native or app views mount.
