---
'@e2e-dev/mobile-experimental': patch
---

Bound Android session teardown to a single 8-second cleanup budget so a hung device cannot stall cleanup and cause the next test to fail with `ENGINE_FAILURE` while the device is still busy.
