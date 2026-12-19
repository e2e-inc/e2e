---
'@e2e-dev/mobile': patch
---

Fix a `DeviceProvider` run that kept waiting, and kept its granted devices, after one worker slot's `acquire` failed. The other slots' `request.signal` now aborts, and a lease granted after the abort is released before the run fails.
