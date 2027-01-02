---
'@e2e-dev/mobile-experimental': patch
---

Bound Android session `close()` and `Drop` teardown to a single shared 8-second cleanup budget so a hung device cannot stall cleanup for up to 75 seconds and cause `DEVICE_BUSY` on subsequent runs.
